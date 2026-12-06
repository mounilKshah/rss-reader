import type { DeviceId, PlatformAdapter } from '../platform/adapter';
import { useRssStore } from '../store/useRssStore';
import type { ReadingSessionEvent } from '../types/rss';

export const SESSIONS_DIR = 'sessions';
export const SESSION_COMPACT_MAX_LINES = 1000;
export const MIN_SESSION_SEC = 5;

const deviceSessionWriteQueues = new Map<DeviceId, Promise<void>>();
const deviceSessionLogLineCounts = new Map<DeviceId, number>();

export interface SessionCompactionResult {
  compacted: boolean;
  reason: 'line_limit' | 'forced' | 'skipped';
  previousLines: number;
  compactedLines: number;
}

export interface SessionLogDiagnostics {
  logPath: string;
  lineCount: number;
}

export function resetSessionManagerStateForTests(): void {
  deviceSessionWriteQueues.clear();
  deviceSessionLogLineCounts.clear();
}

export function formatLocalDateKey(epochMs: number): string {
  const d = new Date(epochMs);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function generateSessionEventId(ts = Date.now()): string {
  const tsPart = (Math.floor(ts) >>> 0).toString(16).padStart(8, '0');
  let randNum: number;
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.getRandomValues === 'function') {
    const arr = new Uint32Array(1);
    globalThis.crypto.getRandomValues(arr);
    randNum = arr[0];
  } else {
    randNum = Math.floor(Math.random() * 0x100000000) >>> 0;
  }
  const randPart = randNum.toString(16).padStart(8, '0');
  return `${tsPart}${randPart}`;
}

function enqueueDeviceSessionWrite<T>(deviceId: DeviceId, task: () => Promise<T>): Promise<T> {
  const previous = deviceSessionWriteQueues.get(deviceId) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(task);
  deviceSessionWriteQueues.set(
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

function clampPct(value: unknown, fallback = 0): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function normalizeParsedSessionEvent(value: unknown): ReadingSessionEvent | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Record<string, unknown>;

  const id = typeof candidate.id === 'string' ? candidate.id.trim() : '';
  const ts = candidate.ts;
  const date = typeof candidate.date === 'string' ? candidate.date.trim() : '';
  const deviceId = typeof candidate.deviceId === 'string' ? candidate.deviceId.trim() : '';
  const itemId = typeof candidate.itemId === 'string' ? candidate.itemId.trim() : '';
  const itemType =
    candidate.itemType === 'article' || candidate.itemType === 'pdf'
      ? candidate.itemType
      : null;
  const title = typeof candidate.title === 'string' ? candidate.title : '';
  const durationSec =
    typeof candidate.durationSec === 'number' && Number.isFinite(candidate.durationSec)
      ? Math.round(candidate.durationSec)
      : 0;

  if (
    !id ||
    typeof ts !== 'number' ||
    !Number.isFinite(ts) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    !deviceId ||
    !itemId ||
    !itemType ||
    durationSec < 1
  ) {
    return null;
  }

  const sourceName =
    typeof candidate.sourceName === 'string' && candidate.sourceName.trim()
      ? candidate.sourceName.trim()
      : undefined;

  return {
    id,
    ts,
    date,
    deviceId,
    itemId,
    itemType,
    title: title || itemId,
    ...(sourceName ? { sourceName } : {}),
    durationSec,
    startPct: clampPct(candidate.startPct, 0),
    endPct: clampPct(candidate.endPct, 0),
  };
}

/**
 * Parses session NDJSON lines safely, ignoring blank lines and malformed/partial trailing lines.
 */
export function parseSessionNdjsonLines(raw: string): ReadingSessionEvent[] {
  const events: ReadingSessionEvent[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const event = normalizeParsedSessionEvent(parsed);
      if (event) {
        events.push(event);
      }
    } catch {
      // Ignore malformed/partial NDJSON lines from mid-Syncthing writes
    }
  }
  return events;
}

export async function loadSessionsFromDisk(
  adapter: PlatformAdapter
): Promise<ReadingSessionEvent[]> {
  const pendingWrite = deviceSessionWriteQueues.get(adapter.deviceId);
  if (pendingWrite) {
    await pendingWrite.catch(() => undefined);
  }

  const files = await adapter.listDir(SESSIONS_DIR);
  const ndjsonFiles = files.filter((name) => name.endsWith('.ndjson')).sort();

  const seenIds = new Set<string>();
  const deduped: ReadingSessionEvent[] = [];

  for (const filename of ndjsonFiles) {
    const raw = await adapter.readTextFile(`${SESSIONS_DIR}/${filename}`);
    if (!raw) {
      if (filename === `${adapter.deviceId}.ndjson`) {
        deviceSessionLogLineCounts.set(adapter.deviceId, 0);
      }
      continue;
    }

    if (filename === `${adapter.deviceId}.ndjson`) {
      deviceSessionLogLineCounts.set(adapter.deviceId, countNonEmptyLines(raw));
    }

    const events = parseSessionNdjsonLines(raw);
    for (const event of events) {
      if (seenIds.has(event.id)) continue;
      seenIds.add(event.id);
      deduped.push(event);
    }
  }

  deduped.sort((a, b) => a.ts - b.ts);
  return deduped;
}

export async function appendSessionEvent(
  adapter: PlatformAdapter,
  event: ReadingSessionEvent
): Promise<void> {
  const normalized = normalizeParsedSessionEvent(event);
  if (!normalized || normalized.durationSec < MIN_SESSION_SEC) {
    return;
  }

  useRssStore.getState().appendSessionEvents([normalized]);

  const path = `${SESSIONS_DIR}/${adapter.deviceId}.ndjson`;
  const payload = JSON.stringify(normalized);

  const updatedLineCount = await enqueueDeviceSessionWrite(adapter.deviceId, async () => {
    await adapter.appendTextFile(path, payload);
    const current = deviceSessionLogLineCounts.get(adapter.deviceId) ?? 0;
    const nextCount = current + 1;
    deviceSessionLogLineCounts.set(adapter.deviceId, nextCount);
    return nextCount;
  });

  if (updatedLineCount > SESSION_COMPACT_MAX_LINES) {
    await compactDeviceSessionLog(adapter).catch(() => {
      // Non-fatal background compaction error; append already persisted
    });
  }
}

export function compactSessionEvents(
  events: readonly ReadingSessionEvent[],
  deviceId: string
): ReadingSessionEvent[] {
  const seenIds = new Set<string>();
  const grouped = new Map<string, ReadingSessionEvent>();

  for (const ev of events) {
    if (seenIds.has(ev.id)) continue;
    seenIds.add(ev.id);

    const key = `${ev.date}\u0000${ev.itemId}`;
    const existing = grouped.get(key);
    if (!existing) {
      grouped.set(key, { ...ev, deviceId });
      continue;
    }

    const isLater = ev.ts >= existing.ts;
    const latestTitle = isLater ? ev.title || existing.title : existing.title || ev.title;
    const latestSourceName = isLater
      ? ev.sourceName ?? existing.sourceName
      : existing.sourceName ?? ev.sourceName;

    grouped.set(key, {
      id: isLater ? ev.id : existing.id,
      ts: Math.max(existing.ts, ev.ts),
      date: ev.date,
      deviceId,
      itemId: ev.itemId,
      itemType: isLater ? ev.itemType : existing.itemType,
      title: latestTitle,
      ...(latestSourceName ? { sourceName: latestSourceName } : {}),
      durationSec: existing.durationSec + ev.durationSec,
      startPct: Math.min(existing.startPct, ev.startPct),
      endPct: Math.max(existing.endPct, ev.endPct),
    });
  }

  return Array.from(grouped.values()).sort((a, b) => a.ts - b.ts);
}

export async function compactDeviceSessionLog(
  adapter: PlatformAdapter,
  options: {
    force?: boolean;
    maxLines?: number;
  } = {}
): Promise<SessionCompactionResult> {
  const { force = false, maxLines = SESSION_COMPACT_MAX_LINES } = options;
  const targetPath = `${SESSIONS_DIR}/${adapter.deviceId}.ndjson`;
  const tmpPath = `${targetPath}.tmp`;

  return enqueueDeviceSessionWrite(adapter.deviceId, async () => {
    const raw = await adapter.readTextFile(targetPath);
    if (!raw) {
      deviceSessionLogLineCounts.set(adapter.deviceId, 0);
      return {
        compacted: false,
        reason: 'skipped',
        previousLines: 0,
        compactedLines: 0,
      };
    }

    const previousLines = countNonEmptyLines(raw);
    deviceSessionLogLineCounts.set(adapter.deviceId, previousLines);
    if (previousLines === 0) {
      return {
        compacted: false,
        reason: 'skipped',
        previousLines: 0,
        compactedLines: 0,
      };
    }

    let reason: SessionCompactionResult['reason'] = 'skipped';
    if (force) {
      reason = 'forced';
    } else if (previousLines > maxLines) {
      reason = 'line_limit';
    } else {
      return {
        compacted: false,
        reason: 'skipped',
        previousLines,
        compactedLines: previousLines,
      };
    }

    const parsedEvents = parseSessionNdjsonLines(raw);
    const canonicalEvents = compactSessionEvents(parsedEvents, adapter.deviceId);
    const compactedContent =
      canonicalEvents.length > 0
        ? `${canonicalEvents.map((ev) => JSON.stringify(ev)).join('\n')}\n`
        : '';

    await adapter.writeTextFile(tmpPath, compactedContent);
    await adapter.renameFile(tmpPath, targetPath);

    deviceSessionLogLineCounts.set(adapter.deviceId, canonicalEvents.length);

    return {
      compacted: true,
      reason,
      previousLines,
      compactedLines: canonicalEvents.length,
    };
  });
}

export async function getSessionLogDiagnostics(
  adapter: PlatformAdapter
): Promise<SessionLogDiagnostics> {
  const logPath = `${SESSIONS_DIR}/${adapter.deviceId}.ndjson`;
  const raw = await adapter.readTextFile(logPath);
  const lineCount = raw ? countNonEmptyLines(raw) : 0;
  deviceSessionLogLineCounts.set(adapter.deviceId, lineCount);
  return {
    logPath,
    lineCount,
  };
}

export async function deleteAllSessionLogs(adapter: PlatformAdapter): Promise<number> {
  const pendingWrite = deviceSessionWriteQueues.get(adapter.deviceId);
  if (pendingWrite) {
    await pendingWrite.catch(() => undefined);
  }

  const entries = await adapter.listDir(SESSIONS_DIR);
  const targets = entries.filter(
    (name) => name.endsWith('.ndjson') || name.endsWith('.ndjson.tmp')
  );
  await Promise.all(targets.map((name) => adapter.deleteFile(`${SESSIONS_DIR}/${name}`)));
  deviceSessionLogLineCounts.clear();
  useRssStore.getState().setSessions([]);
  return targets.length;
}
