import { apiClient, hasApiToken } from '../api/client';
import { db, RssDatabase } from '../db/schema';

export interface HydrationResult {
  feedsCount: number;
  newArticlesCount: number;
}

let activeHydration: Promise<HydrationResult> | null = null;

/**
 * Pulls subscribed feeds and incrementally fetches newly ingested articles into IndexedDB.
 * Uses an in-flight promise guard so concurrent triggers share a single run.
 */
export function hydrateFromServer(database: RssDatabase = db): Promise<HydrationResult> {
  if (activeHydration) {
    return activeHydration;
  }

  activeHydration = runHydration(database).finally(() => {
    activeHydration = null;
  });
  return activeHydration;
}

async function runHydration(database: RssDatabase): Promise<HydrationResult> {
  if (!hasApiToken()) {
    return { feedsCount: 0, newArticlesCount: 0 };
  }

  const serverFeeds = await apiClient.listFeeds();
  const serverFeedIds = new Set(serverFeeds.map((f) => f.id));

  await database.transaction(
    'rw',
    database.feeds,
    database.articles,
    database.articleStates,
    async () => {
      const existingFeeds = await database.feeds.toArray();
      const removedIds = existingFeeds
        .filter((f) => !serverFeedIds.has(f.id))
        .map((f) => f.id);

      if (removedIds.length > 0) {
        await database.feeds.bulkDelete(removedIds);
        await database.articles.where('feedId').anyOf(removedIds).delete();
        await database.articleStates.where('feedId').anyOf(removedIds).delete();
      }

      if (serverFeeds.length > 0) {
        await database.feeds.bulkPut(serverFeeds);
      }
    }
  );

  const cursorRecord = await database.syncMeta.get('article_cursor');
  let since = cursorRecord?.lastSyncAt ?? 0;
  let newArticlesCount = 0;
  const pageLimit = 100;

  while (true) {
    const batch = await apiClient.listArticlesSince(since, pageLimit);
    if (batch.length === 0) {
      break;
    }

    let maxFetchedAt = since;
    for (const article of batch) {
      if (typeof article.fetchedAt === 'number' && article.fetchedAt > maxFetchedAt) {
        maxFetchedAt = article.fetchedAt;
      }
    }

    await database.transaction('rw', database.articles, database.syncMeta, async () => {
      await database.articles.bulkPut(batch);
      if (maxFetchedAt > since) {
        await database.syncMeta.put({
          key: 'article_cursor',
          lastSyncAt: maxFetchedAt,
        });
      }
    });

    newArticlesCount += batch.length;

    if (batch.length < pageLimit || maxFetchedAt <= since) {
      break;
    }
    since = maxFetchedAt;
  }

  return {
    feedsCount: serverFeeds.length,
    newArticlesCount,
  };
}

export async function subscribeFeed(url: string, database: RssDatabase = db) {
  const feed = await apiClient.subscribeFeed(url.trim());
  await database.feeds.put(feed);
  await hydrateFromServer(database);
  return feed;
}

export async function unsubscribeFeed(feedId: string, database: RssDatabase = db): Promise<void> {
  await apiClient.deleteFeed(feedId);
  await database.transaction(
    'rw',
    database.feeds,
    database.articles,
    database.articleStates,
    async () => {
      await database.feeds.delete(feedId);
      await database.articles.where('feedId').equals(feedId).delete();
      await database.articleStates.where('feedId').equals(feedId).delete();
    }
  );
}
