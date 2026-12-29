import type { DeviceId, PlatformAdapter } from '../platform/adapter';
import {
  foldStateEvent,
  isTelemetryStateEvent,
  normalizePdfPosition,
  resolveEventItemId,
  useRssStore,
} from '../store/useRssStore';
import type { Article, ArticleState, ClusterFile, Feed, ItemType, StateEvent } from '../types/rss';
import {
  pruneExpiredBuilds,
  resetBuildMaintenanceStateForTests,
  type BuildPruneResult,
} from './appUpdater';
import { indexPdfFiles } from './pdfIndexer';
import {
  loadSessionsFromDisk,
  resetSessionManagerStateForTests,
  SESSIONS_DIR,
} from './sessionManager';
import type { PurgeTrashResult } from './trashManager';

const FEEDS_FILE = 'feeds.json';
const CLUSTERS_FILE = 'clusters.json';
const ARTICLES_DIR = 'articles';
const TRASH_DIR = 'trash';
const STATE_DIR = 'state';
const STIGNORE_FILE = '.stignore';

export const COMPACT_MAX_LINES = 500;
export const COMPACT_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
export const ARTICLE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
export const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_STIGNORE_CONTENT = [
  '# Local-only temporary compaction files & OS/Mac caches',
  '*.tmp',
  'state/*.tmp',
  'sessions/*.tmp',
  'trash/*.tmp',
  'embeddings.json',
  'embeddings.*',
  'ml/',
  '.DS_Store',
  'Thumbs.db',
  '',
].join('\n');

const LAST_COMPACTED_STORAGE_PREFIX = 'rss_last_compacted_';
const LAST_PRUNED_STORAGE_PREFIX = 'rss_last_pruned_';

const memoryMeta = new Map<string, number>();
const deviceWriteQueues = new Map<DeviceId, Promise<void>>();
const deviceLogLineCounts = new Map<DeviceId, number>();

export interface CompactionResult {
  compacted: boolean;
  reason: 'line_limit' | 'interval' | 'forced' | 'skipped';
  previousLines: number;
  compactedLines: number;
}

export interface PruneResult {
  prunedCount: number;
  preservedSavedCount: number;
  deletedArticleIds: string[];
  skippedReason?: 'not_mac' | 'interval';
}

export interface SyncMaintenanceResult {
  stignoreCreated: boolean;
  compaction: CompactionResult;
  pruning: PruneResult;
  trashPurge: PurgeTrashResult;
  buildPurge: BuildPruneResult;
  conflicts: string[];
}

export interface DeviceLogDiagnostics {
  logPath: string;
  lineCount: number;
  lastCompactedAt: number | null;
  lastPrunedAt: number | null;
}

function readMetaTimestamp(key: string): number | null {
  if (typeof localStorage !== 'undefined') {
    const raw = localStorage.getItem(key);
    if (raw !== null) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed > 0) {
        return parsed;
      }
    }
  }
  return memoryMeta.get(key) ?? null;
}

function writeMetaTimestamp(key: string, ts: number): void {
  memoryMeta.set(key, ts);
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem(key, String(ts));
  }
}

export function resetMaintenanceStateForTests(): void {
  memoryMeta.clear();
  deviceWriteQueues.clear();
  deviceLogLineCounts.clear();
  resetSessionManagerStateForTests();
  resetBuildMaintenanceStateForTests();
}

function enqueueDeviceStateWrite<T>(deviceId: DeviceId, task: () => Promise<T>): Promise<T> {
  const previous = deviceWriteQueues.get(deviceId) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(task);
  deviceWriteQueues.set(
    deviceId,
    next.then(
      () => undefined,
      () => undefined
    )
  );
  return next;
}

function countNonEmptyLines(raw: string): number {
  let count = 0;
  for (const line of raw.split(/\r?\n/)) {
    if (line.trim().length > 0) {
      count++;
    }
  }
  return count;
}

function normalizeParsedStateEvent(value: unknown): StateEvent | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Record<string, unknown>;
  const rawItemId =
    typeof candidate.itemId === 'string' && candidate.itemId.length > 0
      ? candidate.itemId
      : typeof candidate.articleId === 'string' && candidate.articleId.length > 0
        ? candidate.articleId
        : null;
  if (!rawItemId) return null;
  if (typeof candidate.ts !== 'number' || !Number.isFinite(candidate.ts)) return null;

  const pdfPosition = normalizePdfPosition(candidate.pdfPosition);
  const itemType: ItemType =
    candidate.itemType === 'pdf'
      ? 'pdf'
      : candidate.itemType === 'article'
        ? 'article'
        : pdfPosition
          ? 'pdf'
          : 'article';

  const normalized: Record<string, unknown> = {
    ...candidate,
    itemId: rawItemId,
    itemType,
  };
  if (pdfPosition) {
    normalized.pdfPosition = pdfPosition;
  } else {
    delete normalized.pdfPosition;
  }
  if (typeof candidate.feedId !== 'string') {
    if (itemType === 'pdf') {
      normalized.feedId = 'pdf';
    } else {
      delete normalized.feedId;
    }
  }
  return normalized as StateEvent;
}

/**
 * Parses NDJSON lines safely, ignoring blank lines and malformed/partial trailing lines
 * that may occur while Syncthing is mid-write.
 */
export function parseNdjsonLines(raw: string): StateEvent[] {
  const events: StateEvent[] = [];
  const lines = raw.split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const event = normalizeParsedStateEvent(parsed);
      if (event) {
        events.push(event);
      }
    } catch {
      // Ignore malformed/partial NDJSON lines
    }
  }

  return events;
}

export async function loadStateFromDisk(
  adapter: PlatformAdapter
): Promise<Record<string, ArticleState>> {
  // Wait for any in-flight local device writes so disk reads never clobber optimistic state
  const pendingWrite = deviceWriteQueues.get(adapter.deviceId);
  if (pendingWrite) {
    await pendingWrite.catch(() => undefined);
  }

  const files = await adapter.listDir(STATE_DIR);
  const ndjsonFiles = files.filter((name) => name.endsWith('.ndjson')).sort();

  const folded: Record<string, ArticleState> = {};

  const allEvents: StateEvent[] = [];

  for (const filename of ndjsonFiles) {
    const raw = await adapter.readTextFile(`${STATE_DIR}/${filename}`);
    if (!raw) continue;
    if (filename === `${adapter.deviceId}.ndjson`) {
      deviceLogLineCounts.set(adapter.deviceId, countNonEmptyLines(raw));
    }
    const events = parseNdjsonLines(raw);
    for (const event of events) {
      allEvents.push(event);
    }
  }

  allEvents.sort((a, b) => a.ts - b.ts);

  for (const event of allEvents) {
    if (isTelemetryStateEvent(event)) continue;
    const itemId = resolveEventItemId(event);
    if (!itemId) continue;
    folded[itemId] = foldStateEvent(folded[itemId], event);
  }

  return folded;
}

export async function appendStateEvent(
  adapter: PlatformAdapter,
  event: StateEvent
): Promise<void> {
  await appendStateEventsBatch(adapter, [event]);
}

export async function appendStateEventsBatch(
  adapter: PlatformAdapter,
  events: readonly StateEvent[]
): Promise<void> {
  if (events.length === 0) return;

  const store = useRssStore.getState();
  const normalizedEvents = events.map((event) => {
    const normalized = normalizeParsedStateEvent(event) ?? event;
    store.applyStateEvent(normalized);
    return normalized;
  });

  const path = `${STATE_DIR}/${adapter.deviceId}.ndjson`;
  const payload = normalizedEvents.map((ev) => JSON.stringify(ev)).join('\n');

  const updatedLineCount = await enqueueDeviceStateWrite(adapter.deviceId, async () => {
    await adapter.appendTextFile(path, payload);
    const current = deviceLogLineCounts.get(adapter.deviceId) ?? 0;
    const nextCount = current + normalizedEvents.length;
    deviceLogLineCounts.set(adapter.deviceId, nextCount);
    return nextCount;
  });

  if (updatedLineCount > COMPACT_MAX_LINES) {
    await compactDeviceStateLog(adapter).catch(() => {
      // Non-fatal background compaction error; append already persisted
    });
  }
}

interface FoldedDeviceEntry {
  state: ArticleState;
  hasReadPercentage: boolean;
  hasProgressReset: boolean;
  hasPdfPosition: boolean;
  hasSaved: boolean;
  hasArchived: boolean;
  hasNotInterested: boolean;
  hasDeleted: boolean;
  hasDigestHidden: boolean;
}

function buildCanonicalEventsFromRaw(raw: string): StateEvent[] {
  const events = parseNdjsonLines(raw);
  const byItem = new Map<string, FoldedDeviceEntry>();
  const telemetryEvents: StateEvent[] = [];

  for (const event of events) {
    if (isTelemetryStateEvent(event)) {
      telemetryEvents.push(event);
      continue;
    }
    const itemId = resolveEventItemId(event);
    if (!itemId) continue;
    const existing = byItem.get(itemId);
    const nextState = foldStateEvent(existing?.state, event);
    byItem.set(itemId, {
      state: nextState,
      hasReadPercentage:
        (existing?.hasReadPercentage ?? false) ||
        (typeof event.readPercentage === 'number' && Number.isFinite(event.readPercentage)),
      hasProgressReset:
        (existing?.hasProgressReset ?? false) ||
        (typeof event.progressResetTs === 'number' && Number.isFinite(event.progressResetTs)),
      hasPdfPosition:
        (existing?.hasPdfPosition ?? false) || Boolean(normalizePdfPosition(event.pdfPosition)),
      hasSaved: (existing?.hasSaved ?? false) || typeof event.isSaved === 'boolean',
      hasArchived: (existing?.hasArchived ?? false) || typeof event.isArchived === 'boolean',
      hasNotInterested:
        (existing?.hasNotInterested ?? false) ||
        typeof event.isNotInterested === 'boolean' ||
        typeof event.notInterested === 'boolean',
      hasDeleted: (existing?.hasDeleted ?? false) || typeof event.isDeleted === 'boolean',
      hasDigestHidden:
        (existing?.hasDigestHidden ?? false) || typeof event.digestHidden === 'boolean',
    });
  }

  const sortedIds = Array.from(byItem.keys()).sort();
  const canonical: StateEvent[] = [];

  for (const itemId of sortedIds) {
    const entry = byItem.get(itemId)!;
    const { state } = entry;
    const line: StateEvent = {
      itemId: state.itemId,
      itemType: state.itemType,
      ...(state.itemType === 'article' ? { articleId: state.itemId } : {}),
      ...(state.feedId ? { feedId: state.feedId } : {}),
      ...(entry.hasReadPercentage || entry.hasProgressReset
        ? {
            readPercentage: state.readPercentage,
            ...(state.readPercentageTs !== undefined &&
            state.readPercentageTs !== state.updatedAt
              ? { readPercentageTs: state.readPercentageTs }
              : {}),
          }
        : {}),
      ...(entry.hasProgressReset && (state.progressResetTs ?? 0) > 0
        ? { progressResetTs: state.progressResetTs }
        : {}),
      ...(entry.hasPdfPosition && state.pdfPosition
        ? {
            pdfPosition: state.pdfPosition,
            ...(state.pdfPositionTs !== undefined && state.pdfPositionTs !== state.updatedAt
              ? { pdfPositionTs: state.pdfPositionTs }
              : {}),
          }
        : {}),
      ...(entry.hasSaved
        ? {
            isSaved: state.isSaved,
            ...(state.isSavedTs !== state.updatedAt ? { isSavedTs: state.isSavedTs } : {}),
          }
        : {}),
      ...(entry.hasArchived
        ? {
            isArchived: state.isArchived,
            ...(state.isArchivedTs !== state.updatedAt
              ? { isArchivedTs: state.isArchivedTs }
              : {}),
          }
        : {}),
      ...(entry.hasNotInterested
        ? {
            isNotInterested: state.isNotInterested,
            ...(state.isNotInterestedTs !== state.updatedAt
              ? { isNotInterestedTs: state.isNotInterestedTs }
              : {}),
          }
        : {}),
      ...(entry.hasDeleted && typeof state.isDeleted === 'boolean'
        ? {
            isDeleted: state.isDeleted,
            ...(state.isDeletedTs !== undefined && state.isDeletedTs !== state.updatedAt
              ? { isDeletedTs: state.isDeletedTs }
              : {}),
          }
        : {}),
      ...(entry.hasDigestHidden && typeof state.digestHidden === 'boolean'
        ? {
            digestHidden: state.digestHidden,
            ...(state.digestHiddenTs !== undefined && state.digestHiddenTs !== state.updatedAt
              ? { digestHiddenTs: state.digestHiddenTs }
              : {}),
          }
        : {}),
      ts: state.updatedAt,
    };
    canonical.push(line);
  }

  // Keep recent recommendation telemetry events intact (cap to last 500 to bound log growth)
  if (telemetryEvents.length > 0) {
    telemetryEvents.sort((a, b) => a.ts - b.ts);
    const keep = telemetryEvents.slice(-500);
    canonical.push(...keep);
  }

  return canonical;
}

/**
 * Compacts the current device's own `state/<device_id>.ndjson` log into one canonical line per
 * `articleId`, writing to `state/<device_id>.ndjson.tmp` and atomically renaming it over the log.
 * Triggers when line count exceeds `maxLines` (500) or `intervalMs` (7 days) has elapsed.
 */
export async function compactDeviceStateLog(
  adapter: PlatformAdapter,
  options: {
    force?: boolean;
    now?: number;
    maxLines?: number;
    intervalMs?: number;
    lastCompactedAt?: number | null;
  } = {}
): Promise<CompactionResult> {
  const {
    force = false,
    now = Date.now(),
    maxLines = COMPACT_MAX_LINES,
    intervalMs = COMPACT_INTERVAL_MS,
  } = options;
  const targetPath = `${STATE_DIR}/${adapter.deviceId}.ndjson`;
  const tmpPath = `${targetPath}.tmp`;
  const metaKey = `${LAST_COMPACTED_STORAGE_PREFIX}${adapter.deviceId}`;

  return enqueueDeviceStateWrite(adapter.deviceId, async () => {
    const raw = await adapter.readTextFile(targetPath);
    if (!raw) {
      deviceLogLineCounts.set(adapter.deviceId, 0);
      return {
        compacted: false,
        reason: 'skipped',
        previousLines: 0,
        compactedLines: 0,
      };
    }

    const previousLines = countNonEmptyLines(raw);
    deviceLogLineCounts.set(adapter.deviceId, previousLines);
    if (previousLines === 0) {
      return {
        compacted: false,
        reason: 'skipped',
        previousLines: 0,
        compactedLines: 0,
      };
    }

    const lastCompactedAt =
      options.lastCompactedAt !== undefined
        ? options.lastCompactedAt
        : readMetaTimestamp(metaKey);

    if (lastCompactedAt === null && !force && previousLines <= maxLines) {
      writeMetaTimestamp(metaKey, now);
      return {
        compacted: false,
        reason: 'skipped',
        previousLines,
        compactedLines: previousLines,
      };
    }

    let reason: CompactionResult['reason'] = 'skipped';
    if (force) {
      reason = 'forced';
    } else if (previousLines > maxLines) {
      reason = 'line_limit';
    } else if (lastCompactedAt !== null && now - lastCompactedAt >= intervalMs) {
      reason = 'interval';
    } else {
      return {
        compacted: false,
        reason: 'skipped',
        previousLines,
        compactedLines: previousLines,
      };
    }

    const canonicalEvents = buildCanonicalEventsFromRaw(raw);
    const compactedContent =
      canonicalEvents.length > 0
        ? `${canonicalEvents.map((ev) => JSON.stringify(ev)).join('\n')}\n`
        : '';

    await adapter.writeTextFile(tmpPath, compactedContent);
    await adapter.renameFile(tmpPath, targetPath);

    deviceLogLineCounts.set(adapter.deviceId, canonicalEvents.length);
    writeMetaTimestamp(metaKey, now);

    return {
      compacted: true,
      reason,
      previousLines,
      compactedLines: canonicalEvents.length,
    };
  });
}

/**
 * macOS-only retention pruning: at most once per day, deletes `articles/<id>.json` files older
 * than 90 days where the folded state across all devices has `isSaved === false`.
 * Manually saved URLs (`isSaved: true`) are preserved until explicitly unsaved.
 */
export async function pruneExpiredArticles(
  adapter: PlatformAdapter,
  options: {
    force?: boolean;
    now?: number;
    retentionMs?: number;
    pruneIntervalMs?: number;
    lastPrunedAt?: number | null;
  } = {}
): Promise<PruneResult> {
  if (adapter.deviceId !== 'mac') {
    return {
      prunedCount: 0,
      preservedSavedCount: 0,
      deletedArticleIds: [],
      skippedReason: 'not_mac',
    };
  }

  const {
    force = false,
    now = Date.now(),
    retentionMs = ARTICLE_RETENTION_MS,
    pruneIntervalMs = PRUNE_INTERVAL_MS,
  } = options;
  const metaKey = `${LAST_PRUNED_STORAGE_PREFIX}${adapter.deviceId}`;
  const lastPrunedAt =
    options.lastPrunedAt !== undefined ? options.lastPrunedAt : readMetaTimestamp(metaKey);

  if (!force && lastPrunedAt !== null && now - lastPrunedAt < pruneIntervalMs) {
    return {
      prunedCount: 0,
      preservedSavedCount: 0,
      deletedArticleIds: [],
      skippedReason: 'interval',
    };
  }

  const [foldedStates, entries] = await Promise.all([
    loadStateFromDisk(adapter),
    adapter.listDir(ARTICLES_DIR),
  ]);
  const jsonFiles = entries.filter((name) => name.endsWith('.json'));
  const cutoff = now - retentionMs;

  let prunedCount = 0;
  let preservedSavedCount = 0;
  const deletedArticleIds: string[] = [];

  const batchSize = 24;
  for (let i = 0; i < jsonFiles.length; i += batchSize) {
    const batch = jsonFiles.slice(i, i + batchSize);
    await Promise.all(
      batch.map(async (filename) => {
        try {
          const raw = await adapter.readTextFile(`${ARTICLES_DIR}/${filename}`);
          if (!raw) return;
          const parsed: unknown = JSON.parse(raw);
          if (!isValidArticle(parsed)) return;

          const itemState = foldedStates[parsed.id];
          const isSaved = itemState?.isSaved === true;
          const isDeletedUnsaved = itemState?.isDeleted === true && !isSaved;

          const referenceTs =
            parsed.fetchedAt > 0
              ? Math.max(parsed.fetchedAt, parsed.publishedAt || 0)
              : parsed.publishedAt;
          if (!isDeletedUnsaved && (!Number.isFinite(referenceTs) || referenceTs <= 0 || referenceTs >= cutoff)) {
            return;
          }

          if (isSaved) {
            preservedSavedCount++;
            return;
          }

          await adapter.deleteFile(`${ARTICLES_DIR}/${filename}`);
          prunedCount++;
          deletedArticleIds.push(parsed.id);
        } catch {
          // Skip unreadable files without blocking pruning of valid entries
        }
      })
    );
  }

  if (deletedArticleIds.length > 0) {
    const deletedSet = new Set(deletedArticleIds);
    const store = useRssStore.getState();
    const remaining = store.articles.filter((article) => !deletedSet.has(article.id));
    if (remaining.length !== store.articles.length) {
      store.setArticles(remaining);
    }
  }

  writeMetaTimestamp(metaKey, now);

  return {
    prunedCount,
    preservedSavedCount,
    deletedArticleIds,
  };
}

export async function ensureStignore(adapter: PlatformAdapter): Promise<boolean> {
  const existing = await adapter.readTextFile(STIGNORE_FILE);
  if (existing !== null) {
    return false;
  }
  await adapter.writeTextFile(STIGNORE_FILE, DEFAULT_STIGNORE_CONTENT);
  return true;
}

export async function detectSyncConflicts(adapter: PlatformAdapter): Promise<string[]> {
  const dirs = ['', STATE_DIR, SESSIONS_DIR, ARTICLES_DIR, TRASH_DIR, 'pdfs'];
  const conflicts: string[] = [];

  await Promise.all(
    dirs.map(async (dir) => {
      const entries = await adapter.listDir(dir);
      for (const name of entries) {
        if (/\.sync-conflict-/i.test(name)) {
          conflicts.push(dir ? `${dir}/${name}` : name);
        }
      }
    })
  );

  return conflicts.sort();
}

export async function getDeviceLogDiagnostics(
  adapter: PlatformAdapter
): Promise<DeviceLogDiagnostics> {
  const logPath = `${STATE_DIR}/${adapter.deviceId}.ndjson`;
  const raw = await adapter.readTextFile(logPath);
  const lineCount = raw ? countNonEmptyLines(raw) : 0;
  deviceLogLineCounts.set(adapter.deviceId, lineCount);

  return {
    logPath,
    lineCount,
    lastCompactedAt: readMetaTimestamp(`${LAST_COMPACTED_STORAGE_PREFIX}${adapter.deviceId}`),
    lastPrunedAt: readMetaTimestamp(`${LAST_PRUNED_STORAGE_PREFIX}${adapter.deviceId}`),
  };
}

export async function runSyncMaintenance(
  adapter: PlatformAdapter,
  options: { now?: number } = {}
): Promise<SyncMaintenanceResult> {
  const now = options.now ?? Date.now();
  const { purgeExpiredTrash } = await import('./trashManager');
  const stignoreCreated = await ensureStignore(adapter);
  const compaction = await compactDeviceStateLog(adapter, { now });
  const pruning = await pruneExpiredArticles(adapter, { now });
  const trashPurge = await purgeExpiredTrash(adapter, { now });
  const buildPurge = await pruneExpiredBuilds(adapter, { now });
  const conflicts = await detectSyncConflicts(adapter);

  return {
    stignoreCreated,
    compaction,
    pruning,
    trashPurge,
    buildPurge,
    conflicts,
  };
}

export async function loadFeedsFromDisk(adapter: PlatformAdapter): Promise<Feed[]> {
  const raw = await adapter.readTextFile(FEEDS_FILE);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter(
        (item): item is Feed =>
          Boolean(item) &&
          typeof item === 'object' &&
          typeof (item as Feed).id === 'string' &&
          typeof (item as Feed).url === 'string'
      );
    }
    if (
      parsed &&
      typeof parsed === 'object' &&
      Array.isArray((parsed as { feeds?: unknown[] }).feeds)
    ) {
      return (parsed as { feeds: Feed[] }).feeds;
    }
    return [];
  } catch {
    return [];
  }
}

export async function saveFeedsToDisk(
  adapter: PlatformAdapter,
  feeds: Feed[]
): Promise<void> {
  const tmpPath = `${FEEDS_FILE}.tmp`;
  await adapter.writeTextFile(tmpPath, JSON.stringify(feeds, null, 2));
  await adapter.renameFile(tmpPath, FEEDS_FILE);
}

function isValidArticle(value: unknown): value is Article {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.id === 'string' &&
    typeof candidate.feedId === 'string' &&
    typeof candidate.url === 'string' &&
    typeof candidate.title === 'string' &&
    typeof candidate.publishedAt === 'number'
  );
}

export async function loadArticlesFromDisk(adapter: PlatformAdapter): Promise<Article[]> {
  const entries = await adapter.listDir(ARTICLES_DIR);
  const jsonFiles = entries.filter((name) => name.endsWith('.json'));
  const articles: Article[] = [];

  const batchSize = 24;
  for (let i = 0; i < jsonFiles.length; i += batchSize) {
    const batch = jsonFiles.slice(i, i + batchSize);
    const loaded = await Promise.all(
      batch.map(async (filename) => {
        try {
          const raw = await adapter.readTextFile(`${ARTICLES_DIR}/${filename}`);
          if (!raw) return null;
          const parsed: unknown = JSON.parse(raw);
          return isValidArticle(parsed) ? parsed : null;
        } catch {
          return null;
        }
      })
    );
    for (const item of loaded) {
      if (item) {
        articles.push(item);
      }
    }
  }

  articles.sort((a, b) => b.publishedAt - a.publishedAt);
  return articles;
}

export async function loadClustersFromDisk(
  adapter: PlatformAdapter
): Promise<ClusterFile | null> {
  const raw = await adapter.readTextFile(CLUSTERS_FILE);
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof (parsed as ClusterFile).updatedAt === 'number' &&
      Array.isArray((parsed as ClusterFile).clusters)
    ) {
      return parsed as ClusterFile;
    }
    return null;
  } catch {
    return null;
  }
}

export async function hydrateStoreFromDisk(adapter: PlatformAdapter): Promise<void> {
  const { loadTrashFromDisk } = await import('./trashManager');
  const [syncRoot, feeds, articles, trashedArticles, articleStates, sessions, clusters, pdfs, recommendations] =
    await Promise.all([
      adapter.getSyncRoot(),
      loadFeedsFromDisk(adapter),
      loadArticlesFromDisk(adapter),
      loadTrashFromDisk(adapter).catch(() => []),
      loadStateFromDisk(adapter),
      loadSessionsFromDisk(adapter).catch(() => []),
      loadClustersFromDisk(adapter),
      indexPdfFiles(adapter, { updateStore: false }).catch(() => []),
      adapter.readRecommendations().catch(() => null),
    ]);

  const store = useRssStore.getState();
  store.setPlatformInfo(adapter.deviceId, syncRoot);
  store.setFeeds(feeds);
  store.setArticles(articles);
  store.setTrashedArticles(trashedArticles);
  store.setPdfs(pdfs);
  store.setArticleStates(articleStates);
  store.setSessions(sessions);
  store.setClusters(clusters);
  store.setRecommendations(recommendations);
  store.setInitialized(true);
}

export async function syncRemoteStateFromDisk(adapter: PlatformAdapter): Promise<void> {
  const articleStates = await loadStateFromDisk(adapter);
  if (Object.keys(articleStates).length > 0) {
    useRssStore.getState().mergeArticleStates(articleStates);
  }
}

export async function reloadStateAndMetadataFromDisk(adapter: PlatformAdapter): Promise<void> {
  const { loadTrashFromDisk } = await import('./trashManager');
  const statePromise = loadStateFromDisk(adapter).then((articleStates) => {
    useRssStore.getState().setArticleStates(articleStates);
    return articleStates;
  });

  const [feeds, articles, trashedArticles, , sessions, clusters, pdfs, recommendations] =
    await Promise.all([
      loadFeedsFromDisk(adapter),
      loadArticlesFromDisk(adapter),
      loadTrashFromDisk(adapter).catch(() => []),
      statePromise,
      loadSessionsFromDisk(adapter).catch(() => []),
      loadClustersFromDisk(adapter),
      indexPdfFiles(adapter, { updateStore: false }).catch(() => []),
      adapter.readRecommendations().catch(() => null),
    ]);

  const store = useRssStore.getState();
  store.setFeeds(feeds);
  store.setArticles(articles);
  store.setTrashedArticles(trashedArticles);
  store.setPdfs(pdfs);
  store.setSessions(sessions);
  store.setClusters(clusters);
  store.setRecommendations(recommendations);
}
