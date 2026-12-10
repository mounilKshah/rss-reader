import type { PlatformAdapter } from '../platform/adapter';
import { useRssStore } from '../store/useRssStore';
import type { Article, TrashedArticle } from '../types/rss';
import {
  isMacClusteringSupported,
  removeArticlesFromClustersAndCache,
  runMacClustering,
} from './clusterManager';
import { appendStateEvent } from './stateManager';

export const TRASH_DIR = 'trash';
export const TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export interface PurgeTrashResult {
  purgedCount: number;
  purgedArticleIds: string[];
}

function isValidArticlePayload(value: unknown): value is Article {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.id === 'string' &&
    candidate.id.length > 0 &&
    typeof candidate.feedId === 'string' &&
    typeof candidate.url === 'string' &&
    typeof candidate.title === 'string' &&
    typeof candidate.publishedAt === 'number'
  );
}

function isValidTrashedArticle(value: unknown): value is TrashedArticle {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.id === 'string' &&
    candidate.id.length > 0 &&
    typeof candidate.trashedAt === 'number' &&
    Number.isFinite(candidate.trashedAt) &&
    candidate.trashedAt > 0 &&
    isValidArticlePayload(candidate.article)
  );
}

function isIgnoredTrashFile(filename: string): boolean {
  return (
    !filename.endsWith('.json') ||
    filename.startsWith('.') ||
    /\.sync-conflict-/i.test(filename)
  );
}

async function writeTrashEntryAtomic(
  adapter: PlatformAdapter,
  entry: TrashedArticle
): Promise<void> {
  const targetPath = `${TRASH_DIR}/${entry.id}.json`;
  const tmpPath = `${targetPath}.tmp`;
  await adapter.writeTextFile(tmpPath, JSON.stringify(entry));
  await adapter.renameFile(tmpPath, targetPath);
}

async function writeArticleAtomic(
  adapter: PlatformAdapter,
  article: Article
): Promise<void> {
  const targetPath = `articles/${article.id}.json`;
  const tmpPath = `${targetPath}.tmp`;
  await adapter.writeTextFile(tmpPath, JSON.stringify(article));
  await adapter.renameFile(tmpPath, targetPath);
}

export async function loadTrashFromDisk(
  adapter: PlatformAdapter
): Promise<TrashedArticle[]> {
  const entries = await adapter.listDir(TRASH_DIR);
  const jsonFiles = entries.filter((name) => !isIgnoredTrashFile(name));
  const trashed: TrashedArticle[] = [];

  const batchSize = 24;
  for (let i = 0; i < jsonFiles.length; i += batchSize) {
    const batch = jsonFiles.slice(i, i + batchSize);
    const loaded = await Promise.all(
      batch.map(async (filename) => {
        try {
          const raw = await adapter.readTextFile(`${TRASH_DIR}/${filename}`);
          if (!raw) return null;
          const parsed: unknown = JSON.parse(raw);
          return isValidTrashedArticle(parsed) ? parsed : null;
        } catch {
          return null;
        }
      })
    );
    for (const item of loaded) {
      if (item) {
        trashed.push(item);
      }
    }
  }

  trashed.sort((a, b) => b.trashedAt - a.trashedAt);
  return trashed;
}

/**
 * Deletes an individual article from active storage (`articles/<id>.json`, store `articles`,
 * `clusters.json`, and local macOS `embeddings.json`), tombstones it in `state/`, and moves its
 * payload + prior flags to `trash/<id>.json` for 30-day recovery.
 */
export async function moveArticleToTrash(
  adapter: PlatformAdapter,
  articleId: string,
  options: { now?: number } = {}
): Promise<TrashedArticle | null> {
  const now = options.now ?? Date.now();
  const store = useRssStore.getState();

  let article = store.articles.find((a) => a.id === articleId) ?? null;
  if (!article) {
    const raw = await adapter.readTextFile(`articles/${articleId}.json`);
    if (raw) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (isValidArticlePayload(parsed)) {
          article = parsed;
        }
      } catch {
        article = null;
      }
    }
  }

  if (!article) {
    return null;
  }

  const priorState = store.articleStates[article.id];
  const trashedEntry: TrashedArticle = {
    id: article.id,
    article,
    trashedAt: now,
    ...(priorState?.isSaved ? { wasSaved: true } : {}),
    ...(priorState?.isArchived ? { wasArchived: true } : {}),
    ...(priorState?.isNotInterested ? { wasNotInterested: true } : {}),
    ...(priorState && priorState.readPercentage > 0
      ? { readPercentage: priorState.readPercentage }
      : {}),
  };

  await writeTrashEntryAtomic(adapter, trashedEntry);
  await adapter.deleteFile(`articles/${article.id}.json`);

  const latestArticles = useRssStore.getState().articles;
  const remaining = latestArticles.filter((a) => a.id !== article.id);
  if (remaining.length !== latestArticles.length) {
    store.setArticles(remaining);
  }
  store.upsertTrashedArticle(trashedEntry);

  await appendStateEvent(adapter, {
    itemId: article.id,
    itemType: 'article',
    articleId: article.id,
    feedId: article.feedId,
    isDeleted: true,
    ...(priorState?.isSaved ? { isSaved: false } : {}),
    ts: now,
  });

  const idSet = new Set([article.id]);
  await removeArticlesFromClustersAndCache(adapter, idSet, idSet, now);

  return trashedEntry;
}

/**
 * Restores a trashed article from `trash/<id>.json` back to `articles/<id>.json` and Inbox.
 */
export async function restoreArticleFromTrash(
  adapter: PlatformAdapter,
  articleId: string,
  options: { now?: number } = {}
): Promise<Article | null> {
  const now = options.now ?? Date.now();
  const store = useRssStore.getState();

  let entry = store.trashedArticles.find((t) => t.id === articleId) ?? null;
  if (!entry) {
    const raw = await adapter.readTextFile(`${TRASH_DIR}/${articleId}.json`);
    if (raw) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (isValidTrashedArticle(parsed)) {
          entry = parsed;
        }
      } catch {
        entry = null;
      }
    }
  }

  if (!entry) {
    return null;
  }

  await writeArticleAtomic(adapter, entry.article);
  await adapter.deleteFile(`${TRASH_DIR}/${articleId}.json`);

  const currentArticles = useRssStore.getState().articles;
  if (currentArticles.some((a) => a.id === entry.article.id)) {
    store.setArticles([
      ...currentArticles.filter((a) => a.id !== entry.article.id),
      entry.article,
    ]);
  } else {
    store.upsertArticles([entry.article]);
  }
  store.removeTrashedArticle(articleId);

  await appendStateEvent(adapter, {
    itemId: entry.article.id,
    itemType: 'article',
    articleId: entry.article.id,
    feedId: entry.article.feedId,
    isDeleted: false,
    isArchived: false,
    isNotInterested: false,
    ...(entry.wasSaved ? { isSaved: true } : {}),
    ts: now,
  });

  if (isMacClusteringSupported(adapter) && useRssStore.getState().autoClusteringEnabled) {
    void runMacClustering(adapter).catch(() => {});
  }

  return entry.article;
}

/**
 * Permanently removes a single article from `trash/<id>.json`.
 * Preserves the `isDeleted: true` tombstone in `state/` so feed polling does not re-download it.
 */
export async function permanentlyDeleteTrashedArticle(
  adapter: PlatformAdapter,
  articleId: string,
  options: { now?: number } = {}
): Promise<boolean> {
  const now = options.now ?? Date.now();
  const store = useRssStore.getState();
  const hadInStore = store.trashedArticles.some((t) => t.id === articleId);
  const existing = hadInStore || (await adapter.readTextFile(`${TRASH_DIR}/${articleId}.json`)) !== null;

  await adapter.deleteFile(`${TRASH_DIR}/${articleId}.json`);
  store.removeTrashedArticle(articleId);

  const idSet = new Set([articleId]);
  await removeArticlesFromClustersAndCache(adapter, idSet, idSet, now);

  return existing;
}

/**
 * Permanently deletes all articles currently in `trash/`.
 */
export async function emptyTrash(
  adapter: PlatformAdapter,
  options: { now?: number } = {}
): Promise<string[]> {
  const now = options.now ?? Date.now();
  const entries = await adapter.listDir(TRASH_DIR);
  const jsonFiles = entries.filter((name) => !isIgnoredTrashFile(name));
  const ids = jsonFiles.map((name) => name.slice(0, -5));

  const batchSize = 24;
  for (let i = 0; i < jsonFiles.length; i += batchSize) {
    const batch = jsonFiles.slice(i, i + batchSize);
    await Promise.all(batch.map((name) => adapter.deleteFile(`${TRASH_DIR}/${name}`)));
  }

  useRssStore.getState().setTrashedArticles([]);

  if (ids.length > 0) {
    const idSet = new Set(ids);
    await removeArticlesFromClustersAndCache(adapter, idSet, idSet, now);
  }

  return ids;
}

/**
 * Automatically permanently deletes articles in `trash/` older than `retentionMs` (default 30 days).
 */
export async function purgeExpiredTrash(
  adapter: PlatformAdapter,
  options: { now?: number; retentionMs?: number } = {}
): Promise<PurgeTrashResult> {
  const now = options.now ?? Date.now();
  const retentionMs = options.retentionMs ?? TRASH_RETENTION_MS;
  const entries = await adapter.listDir(TRASH_DIR);
  const jsonFiles = entries.filter((name) => !isIgnoredTrashFile(name));

  if (jsonFiles.length === 0) {
    return { purgedCount: 0, purgedArticleIds: [] };
  }

  const cutoff = now - retentionMs;
  const purgedArticleIds: string[] = [];
  const batchSize = 24;

  for (let i = 0; i < jsonFiles.length; i += batchSize) {
    const batch = jsonFiles.slice(i, i + batchSize);
    await Promise.all(
      batch.map(async (filename) => {
        try {
          const raw = await adapter.readTextFile(`${TRASH_DIR}/${filename}`);
          if (!raw) return;
          const parsed: unknown = JSON.parse(raw);
          if (!isValidTrashedArticle(parsed)) return;
          if (parsed.trashedAt <= cutoff) {
            await adapter.deleteFile(`${TRASH_DIR}/${filename}`);
            purgedArticleIds.push(parsed.id);
          }
        } catch {
          // Skip unreadable trash files
        }
      })
    );
  }

  if (purgedArticleIds.length > 0) {
    const purgedSet = new Set(purgedArticleIds);
    const store = useRssStore.getState();
    const remaining = store.trashedArticles.filter((entry) => !purgedSet.has(entry.id));
    if (remaining.length !== store.trashedArticles.length) {
      store.setTrashedArticles(remaining);
    }
    await removeArticlesFromClustersAndCache(adapter, purgedSet, purgedSet, now);
  }

  return {
    purgedCount: purgedArticleIds.length,
    purgedArticleIds,
  };
}
