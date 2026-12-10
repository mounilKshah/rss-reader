import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import * as platformModule from '../platform';
import { BrowserFallbackAdapter } from '../platform/browserAdapter';
import { loadEmbeddingsCache, saveEmbeddingsCache } from '../services/clusterManager';
import { refreshAllFeeds } from '../services/fetcher';
import {
  appendStateEvent,
  detectSyncConflicts,
  hydrateStoreFromDisk,
  loadArticlesFromDisk,
  loadClustersFromDisk,
  loadStateFromDisk,
  resetMaintenanceStateForTests,
  runSyncMaintenance,
  saveFeedsToDisk,
} from '../services/stateManager';
import {
  emptyTrash,
  loadTrashFromDisk,
  moveArticleToTrash,
  permanentlyDeleteTrashedArticle,
  purgeExpiredTrash,
  restoreArticleFromTrash,
  TRASH_RETENTION_MS,
} from '../services/trashManager';
import { useRssStore } from '../store/useRssStore';
import type { Article, ClusterFile, Feed } from '../types/rss';
import { computeArticleId, computeFeedId, normalizeFeedUrl } from '../utils/hash';

function makeArticle(id: string, feedId: string, title: string, publishedAt: number): Article {
  return {
    id,
    feedId,
    sourceName: `Source ${feedId}`,
    guid: `guid-${id}`,
    url: `https://example.com/${feedId}/${id}`,
    title,
    summary: `Summary for ${title}`,
    contentHtml: `<p>${title} body content.</p>`,
    wordCount: 4,
    publishedAt,
    fetchedAt: publishedAt,
  };
}

describe('Individual article delete, Trash Bin, and 30-day retention', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    useRssStore.getState().reset();
    resetMaintenanceStateForTests();
  });

  it('moves an article to trash/, removes active article, clusters, embeddings, and prevents RSS re-fetch', async () => {
    const adapter = new BrowserFallbackAdapter('mac', true);
    const now = 1_760_000_000_000;
    const feedUrl = normalizeFeedUrl('https://feed-a.example.com/rss.xml');
    const feedId = await computeFeedId(feedUrl);
    const feed: Feed = {
      id: feedId,
      url: feedUrl,
      title: 'Feed Alpha',
      lastPolledAt: now - 30_000,
    };

    const a1Url = 'https://feed-a.example.com/post-1';
    const a2Url = 'https://feed-a.example.com/post-2';
    const a1Id = await computeArticleId(feedId, a1Url);
    const a2Id = await computeArticleId(feedId, a2Url);

    const a1: Article = {
      ...makeArticle(a1Id, feedId, 'Delete Me Post', now - 10_000),
      guid: a1Url,
      url: a1Url,
    };
    const a2: Article = {
      ...makeArticle(a2Id, feedId, 'Keep Me Post', now - 5_000),
      guid: a2Url,
      url: a2Url,
    };

    await saveFeedsToDisk(adapter, [feed]);
    await adapter.writeTextFile(`articles/${a1Id}.json`, JSON.stringify(a1));
    await adapter.writeTextFile(`articles/${a2Id}.json`, JSON.stringify(a2));

    const clusters: ClusterFile = {
      updatedAt: now - 1000,
      clusters: [{ id: 'c1', label: 'Systems', articleIds: [a1Id, a2Id] }],
    };
    await adapter.writeTextFile('clusters.json', JSON.stringify(clusters));
    await saveEmbeddingsCache(adapter, { [a1Id]: [0.1, 0.2], [a2Id]: [0.3, 0.4] }, now);

    await appendStateEvent(adapter, {
      articleId: a1Id,
      feedId,
      isSaved: true,
      readPercentage: 35,
      ts: now - 2_000,
    });

    await hydrateStoreFromDisk(adapter);

    const trashed = await moveArticleToTrash(adapter, a1Id, { now });
    expect(trashed).not.toBeNull();
    expect(trashed?.trashedAt).toBe(now);
    expect(trashed?.wasSaved).toBe(true);
    expect(trashed?.readPercentage).toBe(35);

    // Active article file deleted, moved to trash/<id>.json
    expect(await adapter.readTextFile(`articles/${a1Id}.json`)).toBeNull();
    expect(await adapter.readTextFile(`trash/${a1Id}.json`)).not.toBeNull();
    expect(await adapter.readTextFile(`articles/${a2Id}.json`)).not.toBeNull();

    // Store updated
    expect(useRssStore.getState().articles.map((a) => a.id)).toEqual([a2Id]);
    expect(useRssStore.getState().trashedArticles.map((t) => t.id)).toEqual([a1Id]);

    // Clusters & embeddings cleaned up
    const nextClusters = await loadClustersFromDisk(adapter);
    expect(nextClusters?.clusters).toEqual([]);
    const nextVectors = await loadEmbeddingsCache(adapter);
    expect(nextVectors[a1Id]).toBeUndefined();
    expect(nextVectors[a2Id]).toEqual([0.3, 0.4]);

    // Tombstone written so RSS poll will not re-download a1
    const diskState = await loadStateFromDisk(adapter);
    expect(diskState[a1Id]?.isDeleted).toBe(true);
    expect(diskState[a1Id]?.isSaved).toBe(false);

    vi.spyOn(adapter, 'httpGet').mockResolvedValue({
      status: 200,
      headers: {},
      body: `<?xml version="1.0"?><rss version="2.0"><channel><title>Feed Alpha</title>
        <item><title>Delete Me Post</title><link>${a1Url}</link><guid>${a1Url}</guid><description>Body</description></item>
        <item><title>Keep Me Post</title><link>${a2Url}</link><guid>${a2Url}</guid><description>Body</description></item>
      </channel></rss>`,
    });

    const pollRes = await refreshAllFeeds(adapter, { force: true });
    expect(pollRes.newArticlesCount).toBe(0);
    expect(await adapter.readTextFile(`articles/${a1Id}.json`)).toBeNull();
  });

  it('restores a trashed article from trash/ back into articles/ and Inbox', async () => {
    const adapter = new BrowserFallbackAdapter('mac', false);
    const now = 1_760_000_000_000;
    const article = makeArticle('art-restore', 'feed-1', 'Restorable Post', now - 5_000);

    await adapter.writeTextFile(`articles/${article.id}.json`, JSON.stringify(article));
    await hydrateStoreFromDisk(adapter);

    await moveArticleToTrash(adapter, article.id, { now });
    expect(await adapter.readTextFile(`articles/${article.id}.json`)).toBeNull();
    expect((await loadTrashFromDisk(adapter)).map((t) => t.id)).toEqual([article.id]);

    const restored = await restoreArticleFromTrash(adapter, article.id, { now: now + 10_000 });
    expect(restored?.id).toBe(article.id);
    expect(await adapter.readTextFile(`trash/${article.id}.json`)).toBeNull();
    expect(await adapter.readTextFile(`articles/${article.id}.json`)).not.toBeNull();

    const diskArticles = await loadArticlesFromDisk(adapter);
    expect(diskArticles.map((a) => a.id)).toEqual([article.id]);
    expect(useRssStore.getState().articles.map((a) => a.id)).toEqual([article.id]);
    expect(useRssStore.getState().trashedArticles).toEqual([]);

    const states = await loadStateFromDisk(adapter);
    expect(states[article.id]?.isDeleted).toBe(false);
    expect(states[article.id]?.isArchived).toBe(false);
  });

  it('maintains 30-day auto permanent delete via purgeExpiredTrash & runSyncMaintenance and detects trash sync conflicts', async () => {
    const adapter = new BrowserFallbackAdapter('mac', true);
    const now = 1_765_000_000_000;
    const dayMs = 24 * 60 * 60 * 1000;

    const recent = makeArticle('recent-trash', 'feed-1', 'Deleted Yesterday', now - dayMs);
    const expired = makeArticle('expired-trash', 'feed-1', 'Deleted 31 Days Ago', now - 35 * dayMs);

    await adapter.writeTextFile(`articles/${recent.id}.json`, JSON.stringify(recent));
    await adapter.writeTextFile(`articles/${expired.id}.json`, JSON.stringify(expired));
    await hydrateStoreFromDisk(adapter);

    await moveArticleToTrash(adapter, recent.id, { now: now - dayMs });
    await moveArticleToTrash(adapter, expired.id, { now: now - (TRASH_RETENTION_MS + 1000) });

    // Also place a sync-conflict file in trash/ to verify detectSyncConflicts scans trash/
    await adapter.writeTextFile('trash/sample.sync-conflict-20261210.json', '{}');

    const maint = await runSyncMaintenance(adapter, { now });
    expect(maint.trashPurge.purgedCount).toBe(1);
    expect(maint.trashPurge.purgedArticleIds).toEqual([expired.id]);
    expect(maint.conflicts).toContain('trash/sample.sync-conflict-20261210.json');

    expect(await adapter.readTextFile(`trash/${expired.id}.json`)).toBeNull();
    expect(await adapter.readTextFile(`trash/${recent.id}.json`)).not.toBeNull();
    expect(useRssStore.getState().trashedArticles.map((t) => t.id)).toEqual([recent.id]);

    // Explicitly calling purgeExpiredTrash before 30 days leaves recent item intact
    const secondPurge = await purgeExpiredTrash(adapter, { now: now + 5 * dayMs });
    expect(secondPurge.purgedCount).toBe(0);
    expect(await adapter.readTextFile(`trash/${recent.id}.json`)).not.toBeNull();

    // Sync conflicts helper directly detects trash/ conflicts
    expect(await detectSyncConflicts(adapter)).toContain('trash/sample.sync-conflict-20261210.json');
  });

  it('supports permanent single delete and emptyTrash', async () => {
    const adapter = new BrowserFallbackAdapter('android', false);
    const now = 1_765_000_000_000;
    const a1 = makeArticle('t1', 'feed-1', 'Trash One', now - 1000);
    const a2 = makeArticle('t2', 'feed-1', 'Trash Two', now - 2000);

    await adapter.writeTextFile(`articles/${a1.id}.json`, JSON.stringify(a1));
    await adapter.writeTextFile(`articles/${a2.id}.json`, JSON.stringify(a2));
    await hydrateStoreFromDisk(adapter);

    await moveArticleToTrash(adapter, a1.id, { now });
    await moveArticleToTrash(adapter, a2.id, { now });

    expect(await permanentlyDeleteTrashedArticle(adapter, a1.id, { now })).toBe(true);
    expect(await adapter.readTextFile(`trash/${a1.id}.json`)).toBeNull();
    expect(useRssStore.getState().trashedArticles.map((t) => t.id)).toEqual([a2.id]);

    const emptied = await emptyTrash(adapter, { now });
    expect(emptied).toEqual([a2.id]);
    expect(await adapter.readTextFile(`trash/${a2.id}.json`)).toBeNull();
    expect(useRssStore.getState().trashedArticles).toEqual([]);
  });

  it('allows deleting an individual article from Inbox, finding it in Feed Trash Bin, and restoring it in UI', async () => {
    const adapter = new BrowserFallbackAdapter('mac', false);
    const now = Date.now();

    const feedA: Feed = {
      id: 'feed-a',
      url: 'https://feed-a.example.com/rss.xml',
      title: 'Feed Alpha',
      lastPolledAt: now - 10_000,
    };
    const feedB: Feed = {
      id: 'feed-b',
      url: 'https://feed-b.example.com/rss.xml',
      title: 'Feed Beta',
      lastPolledAt: now - 10_000,
    };

    const a1 = makeArticle('a1', 'feed-a', 'Individual Delete Target', now - 5_000);
    const b1 = makeArticle('b1', 'feed-b', 'Keep Beta Article', now - 4_000);

    await saveFeedsToDisk(adapter, [feedA, feedB]);
    await adapter.writeTextFile(`articles/${a1.id}.json`, JSON.stringify(a1));
    await adapter.writeTextFile(`articles/${b1.id}.json`, JSON.stringify(b1));

    vi.spyOn(platformModule, 'getPlatformAdapter').mockReturnValue(adapter);

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('Individual Delete Target')).toBeInTheDocument();
    });

    // Delete individual article from Inbox
    fireEvent.click(screen.getByRole('button', { name: 'Delete Individual Delete Target' }));

    await waitFor(() => {
      expect(screen.queryByText('Individual Delete Target')).not.toBeInTheDocument();
    });
    expect(screen.getByText('Keep Beta Article')).toBeInTheDocument();
    expect(screen.getByText(/Moved "Individual Delete Target" to Trash\./i)).toBeInTheDocument();

    // Navigate to Feeds -> Trash Bin section
    fireEvent.click(screen.getByRole('button', { name: /^Feeds/i }));

    const trashSection = await screen.findByRole('region', { name: 'Trash Bin' });
    expect(within(trashSection).getByText('Trash Bin (1)')).toBeInTheDocument();
    expect(within(trashSection).getByText('Individual Delete Target')).toBeInTheDocument();
    expect(within(trashSection).getByText(/30 days left/i)).toBeInTheDocument();

    // Search in Trash Bin
    const searchInput = within(trashSection).getByLabelText('Search deleted articles');
    fireEvent.change(searchInput, { target: { value: 'nonexistent' } });
    expect(
      within(trashSection).getByText(/No deleted articles match the current filter\./i)
    ).toBeInTheDocument();

    fireEvent.change(searchInput, { target: { value: 'Delete Target' } });
    expect(within(trashSection).getByText('Individual Delete Target')).toBeInTheDocument();

    // Restore from Trash Bin
    fireEvent.click(
      within(trashSection).getByRole('button', { name: 'Restore Individual Delete Target' })
    );

    await waitFor(() => {
      expect(within(trashSection).getByText('Trash Bin (0)')).toBeInTheDocument();
    });

    // Verify article is back in Inbox
    fireEvent.click(screen.getByRole('button', { name: /^Inbox/i }));
    await waitFor(() => {
      expect(screen.getByText('Individual Delete Target')).toBeInTheDocument();
    });
  }, 15000);
});
