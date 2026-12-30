import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../App';
import { resetPlatformAdapterForTests } from '../platform';
import { BrowserFallbackAdapter } from '../platform/browserAdapter';
import { CLUSTER_MODEL_ID } from '../services/clusteringAlgorithm';
import {
  deleteAllArticlesAndFiles,
  deleteFeedInboxArticles,
  refreshAllFeeds,
} from '../services/fetcher';
import { indexPdfFiles } from '../services/pdfIndexer';
import {
  appendStateEvent,
  compactDeviceStateLog,
  loadArticlesFromDisk,
  loadStateFromDisk,
  resetMaintenanceStateForTests,
} from '../services/stateManager';
import { useRssStore } from '../store/useRssStore';
import type { Article, Feed } from '../types/rss';
import { computeArticleId } from '../utils/hash';

function makeArticle(
  id: string,
  feedId: string,
  title: string,
  publishedAt: number
): Article {
  return {
    id,
    feedId,
    guid: `guid-${id}`,
    url: `https://example.com/${feedId}/${id}`,
    title,
    summary: `Summary for ${title}`,
    contentHtml: `<p>${title} full text</p>`,
    publishedAt,
    fetchedAt: publishedAt,
  };
}

describe('Delete all inbox articles for a subscribed feed (preserve Saved only)', () => {
  beforeEach(() => {
    localStorage.clear();
    useRssStore.getState().reset();
    resetMaintenanceStateForTests();
    resetPlatformAdapterForTests();
    vi.restoreAllMocks();
  });

  it('deletes unsaved inbox articles from disk, store, and clusters, preserves Saved only, and prevents re-fetch on poll', async () => {
    const adapter = new BrowserFallbackAdapter('mac', true);
    const now = Date.now();

    const feedA: Feed = {
      id: 'feed-a',
      url: 'https://feed-a.example.com/rss.xml',
      title: 'Feed A',
      lastPolledAt: now - 60_000,
    };
    const feedB: Feed = {
      id: 'feed-b',
      url: 'https://feed-b.example.com/rss.xml',
      title: 'Feed B',
      lastPolledAt: now - 60_000,
    };
    await adapter.writeTextFile('feeds.json', JSON.stringify([feedA, feedB]));

    const a1Id = await computeArticleId('feed-a', 'https://feed-a.example.com/1');
    const a2Id = await computeArticleId('feed-a', 'https://feed-a.example.com/2');
    const a3Id = await computeArticleId('feed-a', 'https://feed-a.example.com/3');
    const a4Id = await computeArticleId('feed-a', 'https://feed-a.example.com/4');
    const b1Id = await computeArticleId('feed-b', 'https://feed-b.example.com/1');

    const articles: Article[] = [
      { ...makeArticle(a1Id, 'feed-a', 'A1 Unread Inbox', now - 10_000), guid: 'https://feed-a.example.com/1', url: 'https://feed-a.example.com/1' },
      { ...makeArticle(a2Id, 'feed-a', 'A2 InProgress Inbox', now - 20_000), guid: 'https://feed-a.example.com/2', url: 'https://feed-a.example.com/2' },
      { ...makeArticle(a3Id, 'feed-a', 'A3 Saved Inbox', now - 30_000), guid: 'https://feed-a.example.com/3', url: 'https://feed-a.example.com/3' },
      { ...makeArticle(a4Id, 'feed-a', 'A4 Already Archived', now - 40_000), guid: 'https://feed-a.example.com/4', url: 'https://feed-a.example.com/4' },
      { ...makeArticle(b1Id, 'feed-b', 'B1 Other Feed', now - 15_000), guid: 'https://feed-b.example.com/1', url: 'https://feed-b.example.com/1' },
    ];
    for (const article of articles) {
      await adapter.writeTextFile(`articles/${article.id}.json`, JSON.stringify(article));
    }

    await appendStateEvent(adapter, {
      articleId: a2Id,
      feedId: 'feed-a',
      readPercentage: 45,
      ts: now - 5_000,
    });
    await appendStateEvent(adapter, {
      articleId: a3Id,
      feedId: 'feed-a',
      isSaved: true,
      readPercentage: 30,
      ts: now - 4_000,
    });
    await appendStateEvent(adapter, {
      articleId: a4Id,
      feedId: 'feed-a',
      isArchived: true,
      ts: now - 3_000,
    });

    await adapter.writeTextFile(
      'clusters.json',
      JSON.stringify({
        updatedAt: now,
        clusters: [
          { id: 'c1', label: 'A Topic', articleIds: [a1Id, a2Id, a3Id] },
        ],
      })
    );
    await adapter.writeLocalAppDataFile(
      'embeddings.json',
      JSON.stringify({
        modelId: CLUSTER_MODEL_ID,
        updatedAt: now,
        vectors: {
          [a1Id]: [1, 0],
          [a2Id]: [0, 1],
          [a3Id]: [1, 0],
          [b1Id]: [0, 1],
        },
      })
    );

    useRssStore.getState().setFeeds([feedA, feedB]);
    useRssStore.getState().setArticles(articles);

    const result = await deleteFeedInboxArticles(adapter, 'feed-a', { now });
    expect(result.deletedCount).toBe(2);
    expect(result.preservedSavedCount).toBe(1);
    expect(result.totalClearedCount).toBe(3);
    expect(result.deletedArticleIds.sort()).toEqual([a1Id, a2Id].sort());
    expect(result.preservedSavedIds).toEqual([a3Id]);

    // Unsaved inbox articles are deleted from disk; Saved (a3) & Archived (a4) & other feed (b1) stay on disk
    expect(await adapter.readTextFile(`articles/${a1Id}.json`)).toBeNull();
    expect(await adapter.readTextFile(`articles/${a2Id}.json`)).toBeNull();
    expect(await adapter.readTextFile(`articles/${a3Id}.json`)).not.toBeNull();
    expect(await adapter.readTextFile(`articles/${a4Id}.json`)).not.toBeNull();
    expect(await adapter.readTextFile(`articles/${b1Id}.json`)).not.toBeNull();

    // Synced clusters exclude deleted inbox items (including Saved a3)
    const clustersRaw = await adapter.readTextFile('clusters.json');
    expect(JSON.parse(clustersRaw!).clusters).toEqual([]);

    // Local macOS embeddings cache pruned deleted unsaved vectors while keeping others
    const embeddingsRaw = await adapter.readLocalAppDataFile('embeddings.json');
    const parsedEmbeddings = JSON.parse(embeddingsRaw!);
    expect(parsedEmbeddings.vectors[a1Id]).toBeUndefined();
    expect(parsedEmbeddings.vectors[a2Id]).toBeUndefined();
    expect(parsedEmbeddings.vectors[b1Id]).toEqual([0, 1]);

    // Compaction preserves isDeleted tombstones
    await compactDeviceStateLog(adapter, { force: true, now });
    const folded = await loadStateFromDisk(adapter);
    expect(folded[a1Id]?.isDeleted).toBe(true);
    expect(folded[a3Id]?.isDeleted).toBe(true);
    expect(folded[a3Id]?.isSaved).toBe(true);
    expect(folded[a4Id]?.isDeleted).toBeFalsy();

    // Polling Feed A with old + new items does NOT re-fetch deleted items, only brand-new item
    vi.spyOn(adapter, 'httpGet').mockImplementation(async (url) => {
      if (url.includes('feed-a')) {
        return {
          status: 200,
          headers: {},
          body: `<?xml version="1.0" encoding="UTF-8"?>
            <rss version="2.0"><channel><title>Feed A</title>
              <item><title>A1 Unread Inbox</title><link>https://feed-a.example.com/1</link><guid>https://feed-a.example.com/1</guid></item>
              <item><title>A2 InProgress Inbox</title><link>https://feed-a.example.com/2</link><guid>https://feed-a.example.com/2</guid></item>
              <item><title>A5 Brand New Article</title><link>https://feed-a.example.com/5</link><guid>https://feed-a.example.com/5</guid><description>Fresh content over RSS feed.</description></item>
            </channel></rss>`,
        };
      }
      return {
        status: 304,
        headers: {},
        body: '',
      };
    });

    const pollSummary = await refreshAllFeeds(adapter, { force: true });
    expect(pollSummary.newArticlesCount).toBe(1);
    const diskArticlesAfterPoll = await loadArticlesFromDisk(adapter);
    expect(diskArticlesAfterPoll.map((a) => a.title)).toEqual(
      expect.arrayContaining(['A5 Brand New Article', 'A3 Saved Inbox', 'A4 Already Archived', 'B1 Other Feed'])
    );
    expect(diskArticlesAfterPoll.find((a) => a.id === a1Id)).toBeUndefined();
    expect(diskArticlesAfterPoll.find((a) => a.id === a2Id)).toBeUndefined();
  });

  it('clears a feed inbox from Feeds Manager and Inbox filter while keeping Saved articles in Saved only', async () => {
    const adapter = new BrowserFallbackAdapter('mac');
    const now = Date.now();

    const feedA: Feed = {
      id: 'feed-a',
      url: 'https://feed-a.example.com/rss.xml',
      title: 'Feed Alpha',
      lastPolledAt: now - 30_000,
    };
    const feedB: Feed = {
      id: 'feed-b',
      url: 'https://feed-b.example.com/rss.xml',
      title: 'Feed Beta',
      lastPolledAt: now - 30_000,
    };
    await adapter.writeTextFile('feeds.json', JSON.stringify([feedA, feedB]));

    const articles: Article[] = [
      makeArticle('a-unread', 'feed-a', 'Alpha Unread Article', now - 10_000),
      makeArticle('a-progress', 'feed-a', 'Alpha In Progress Article', now - 20_000),
      makeArticle('a-saved', 'feed-a', 'Alpha Saved Article', now - 30_000),
      makeArticle('b-unread', 'feed-b', 'Beta Inbox Article', now - 15_000),
    ];
    for (const article of articles) {
      await adapter.writeTextFile(`articles/${article.id}.json`, JSON.stringify(article));
    }

    await appendStateEvent(adapter, {
      articleId: 'a-progress',
      feedId: 'feed-a',
      readPercentage: 50,
      ts: now - 5_000,
    });
    await appendStateEvent(adapter, {
      articleId: 'a-saved',
      feedId: 'feed-a',
      isSaved: true,
      readPercentage: 40,
      ts: now - 4_000,
    });

    const platformModule = await import('../platform');
    vi.spyOn(platformModule, 'getPlatformAdapter').mockReturnValue(adapter);

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('Alpha Unread Article')).toBeInTheDocument();
    });
    expect(screen.getByText('Alpha Saved Article')).toBeInTheDocument();
    expect(screen.getByText('Beta Inbox Article')).toBeInTheDocument();

    // Open Feeds Manager and clear Feed Alpha's inbox
    fireEvent.click(screen.getByRole('button', { name: /^Feeds/i }));

    fireEvent.click(
      screen.getByRole('button', { name: 'Delete inbox articles for Feed Alpha' })
    );
    fireEvent.click(
      screen.getByRole('button', { name: 'Confirm delete inbox articles for Feed Alpha' })
    );

    await waitFor(() => {
      expect(
        screen.getByText(/Deleted 2 inbox articles from Feed Alpha\. Kept 1 saved article in Saved\./i)
      ).toBeInTheDocument();
    });

    // Inbox: all 3 Feed Alpha articles (including Saved one) are gone; Feed Beta remains
    fireEvent.click(screen.getByRole('button', { name: /^Inbox/i }));
    expect(screen.queryByText('Alpha Unread Article')).not.toBeInTheDocument();
    expect(screen.queryByText('Alpha In Progress Article')).not.toBeInTheDocument();
    expect(screen.queryByText('Alpha Saved Article')).not.toBeInTheDocument();
    expect(screen.getByText('Beta Inbox Article')).toBeInTheDocument();

    // In Progress: neither Alpha In Progress nor Alpha Saved appears
    fireEvent.click(screen.getByRole('button', { name: /^In Progress/i }));
    expect(screen.queryByText('Alpha In Progress Article')).not.toBeInTheDocument();
    expect(screen.queryByText('Alpha Saved Article')).not.toBeInTheDocument();

    // Archive (inside Feeds dropdown): none of the deleted articles moved into Archive
    fireEvent.click(screen.getByRole('button', { name: /^Feeds/i }));
    const archivedToggle = screen.getByRole('button', { name: /^Archived \(/i });
    expect(archivedToggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(archivedToggle);
    expect(screen.queryByText('Alpha Unread Article')).not.toBeInTheDocument();
    expect(screen.queryByText('Alpha Saved Article')).not.toBeInTheDocument();

    // Saved: Alpha Saved Article stays preserved ONLY here
    fireEvent.click(screen.getByRole('button', { name: /^Saved/i }));
    expect(screen.getByText('Alpha Saved Article')).toBeInTheDocument();

    // Also verify contextual Delete Inbox button inside Inbox when filtering by Feed Beta
    const navForBeta = screen.getByRole('navigation', { name: 'Primary navigation' });
    fireEvent.click(within(navForBeta).getByRole('button', { name: /^Inbox/i }));
    fireEvent.click(screen.getByTitle('Filter by Feed Beta'));
    fireEvent.click(screen.getByRole('button', { name: /Delete Feed Beta Inbox \(1\)/i }));
    fireEvent.click(screen.getByRole('button', { name: /Confirm Delete \(1\)/i }));

    await waitFor(() => {
      expect(screen.queryByText('Beta Inbox Article')).not.toBeInTheDocument();
    });
  }, 15000);

  it('deletes all unsaved articles, PDFs, clusters, and embeddings across feeds via Delete All Articles & Files UI while keeping Saved items only', async () => {
    const adapter = new BrowserFallbackAdapter('mac', true);
    const now = Date.now();

    const feedA: Feed = {
      id: 'feed-a',
      url: 'https://feed-a.example.com/rss.xml',
      title: 'Feed Alpha',
      lastPolledAt: now - 30_000,
    };
    const feedB: Feed = {
      id: 'feed-b',
      url: 'https://feed-b.example.com/rss.xml',
      title: 'Feed Beta',
      lastPolledAt: now - 30_000,
    };
    await adapter.writeTextFile('feeds.json', JSON.stringify([feedA, feedB]));

    const articles: Article[] = [
      makeArticle('a-unread', 'feed-a', 'Alpha Unread', now - 10_000),
      makeArticle('a-archived', 'feed-a', 'Alpha Archived', now - 20_000),
      makeArticle('b-saved', 'feed-b', 'Beta Saved Article', now - 30_000),
    ];
    for (const article of articles) {
      await adapter.writeTextFile(`articles/${article.id}.json`, JSON.stringify(article));
    }

    adapter.writeBinaryFile(
      'pdfs/unsaved-doc.pdf',
      new TextEncoder().encode('%PDF-1.4 unsaved'),
      now - 5_000
    );
    adapter.writeBinaryFile(
      'pdfs/saved-doc.pdf',
      new TextEncoder().encode('%PDF-1.4 saved'),
      now - 2_000
    );
    const pdfs = await indexPdfFiles(adapter, { updateStore: false });
    const savedPdf = pdfs.find((p) => p.fileName === 'saved-doc.pdf')!;
    const unsavedPdf = pdfs.find((p) => p.fileName === 'unsaved-doc.pdf')!;

    await appendStateEvent(adapter, {
      articleId: 'a-archived',
      feedId: 'feed-a',
      isArchived: true,
      ts: now - 3_000,
    });
    await appendStateEvent(adapter, {
      articleId: 'b-saved',
      feedId: 'feed-b',
      isSaved: true,
      readPercentage: 25,
      ts: now - 2_000,
    });
    await appendStateEvent(adapter, {
      itemId: savedPdf.id,
      itemType: 'pdf',
      feedId: 'pdf',
      isSaved: true,
      ts: now - 1_500,
    });

    await adapter.writeTextFile(
      'clusters.json',
      JSON.stringify({
        updatedAt: now,
        clusters: [{ id: 'c1', label: 'Cluster', articleIds: ['a-unread', 'b-saved'] }],
      })
    );
    await adapter.writeLocalAppDataFile(
      'embeddings.json',
      JSON.stringify({
        modelId: CLUSTER_MODEL_ID,
        updatedAt: now,
        vectors: { 'a-unread': [1, 0], 'b-saved': [1, 0] },
      })
    );

    const platformModule = await import('../platform');
    vi.spyOn(platformModule, 'getPlatformAdapter').mockReturnValue(adapter);

    render(<App />);
    await waitFor(() => {
      expect(screen.getByText('Alpha Unread')).toBeInTheDocument();
    });

    // Click Delete All Articles & Files in Feeds Manager
    fireEvent.click(screen.getByRole('button', { name: /^Feeds/i }));
    fireEvent.click(screen.getByRole('button', { name: /Delete All Articles & Files/i }));
    fireEvent.click(screen.getByRole('button', { name: /Confirm Delete All/i }));

    await waitFor(() => {
      expect(
        screen.getByText(
          /Deleted 2 unsaved article\(s\) and 1 unsaved PDF file\(s\)\. Kept 2 saved item\(s\) in Saved\./i
        )
      ).toBeInTheDocument();
    });

    // Subscribed feeds remain intact
    expect(screen.getByText('Feed Alpha')).toBeInTheDocument();
    expect(screen.getByText('Feed Beta')).toBeInTheDocument();

    // Disk checks: unsaved files deleted, Saved article & Saved PDF kept, clusters & embeddings cleared
    expect(await adapter.readTextFile('articles/a-unread.json')).toBeNull();
    expect(await adapter.readTextFile('articles/a-archived.json')).toBeNull();
    expect(await adapter.readTextFile('articles/b-saved.json')).not.toBeNull();
    expect((await adapter.listPdfFiles()).map((p) => p.fileName)).toEqual(['saved-doc.pdf']);
    expect(JSON.parse((await adapter.readTextFile('clusters.json'))!).clusters).toEqual([]);
    expect(JSON.parse((await adapter.readLocalAppDataFile('embeddings.json'))!).vectors).toEqual(
      {}
    );

    // Inbox, In Progress, Archive are completely empty; Saved retains ONLY Beta Saved Article + saved-doc
    fireEvent.click(screen.getByRole('button', { name: /^Inbox/i }));
    expect(screen.getByText('Inbox zero')).toBeInTheDocument();
    expect(screen.queryByText('unsaved-doc')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /^In Progress/i }));
    expect(screen.getByText('Nothing in progress')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /^Feeds/i }));
    const archivedToggleAfterClear = screen.getByRole('button', { name: /^Archived \(0\)/i });
    expect(archivedToggleAfterClear).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(archivedToggleAfterClear);
    expect(screen.getByText('Archive is empty')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /^Saved/i }));
    expect(screen.getByText('Beta Saved Article')).toBeInTheDocument();
    expect(screen.getByText('saved doc')).toBeInTheDocument();
    expect(screen.queryByText('unsaved doc')).not.toBeInTheDocument();

    // Ensure helper export is exercised cleanly
    const noopResult = await deleteAllArticlesAndFiles(adapter, { now: now + 1000 });
    expect(noopResult.deletedArticleIds).toEqual([]);
    expect(noopResult.deletedPdfIds).toEqual([]);
    expect(unsavedPdf.id).not.toBe(savedPdf.id);
  }, 15000);
});
