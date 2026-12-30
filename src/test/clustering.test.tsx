import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../App';
import { resetPlatformAdapterForTests } from '../platform';
import { BrowserFallbackAdapter } from '../platform/browserAdapter';
import {
  CLUSTER_DISTANCE_THRESHOLD,
  CLUSTER_FALLBACK_MIN_ARTICLES,
  CLUSTER_MODEL_ID,
  CLUSTER_POOLING,
  buildClusteringInputText,
  centerEmbeddings,
  clusterArticlesUpgma,
  filterEligibleArticlesForClustering,
  normalizeL2,
  selectArticlesForClustering,
} from '../services/clusteringAlgorithm';
import {
  EMBEDDINGS_CACHE_FILE,
  deleteAllClusters,
  isAutoClusteringEnabled,
  loadEmbeddingsCache,
  redoMacClustering,
  resetClusterWorkerForTests,
  runMacClustering,
  setAutoClusteringEnabled,
  stopMacClustering,
} from '../services/clusterManager';
import { useRssStore } from '../store/useRssStore';
import type { Article, ReadingState } from '../types/rss';

function makeArticle(
  id: string,
  title: string,
  publishedAt: number,
  summary = `${title} summary`
): Article {
  return {
    id,
    feedId: 'f1',
    guid: id,
    url: `https://example.com/${id}`,
    title,
    summary,
    contentHtml: `<p>${summary}</p>`,
    publishedAt,
    fetchedAt: publishedAt,
  };
}

describe('Milestone 4: macOS Topic Clustering (bge-base-en-v1.5 + Mean-Centered UPGMA + c-TF-IDF)', () => {
  beforeEach(() => {
    localStorage.clear();
    useRssStore.getState().reset();
    resetPlatformAdapterForTests();
    resetClusterWorkerForTests();
  });

  it('uses Xenova/bge-base-en-v1.5 with CLS pooling and extracts up to 1500 chars with HTML fallback', () => {
    expect(CLUSTER_MODEL_ID).toBe('Xenova/bge-base-en-v1.5');
    expect(CLUSTER_POOLING).toBe('cls');

    const longArticle = makeArticle('a1', 'Title', 1000, 'x'.repeat(2000));
    const input = buildClusteringInputText(longArticle);
    expect(input.startsWith('Title\n')).toBe(true);
    expect(input.length).toBe(1500);

    const sparseSummaryArticle: Article = {
      ...makeArticle('a2', 'Sparse Summary Title', 1000, 'Short'),
      contentHtml:
        '<article><p>PostgreSQL vacuum tuning and index bloat remediation for high-write transactional workloads across partitioned tables.</p></article>',
    };
    const fallbackInput = buildClusteringInputText(sparseSummaryArticle);
    expect(fallbackInput).toContain('PostgreSQL vacuum tuning');
  });

  it('filters to unread, non-archived, non-not-interested articles from last 14 days', () => {
    const now = 1_765_000_000_000;
    const day = 24 * 60 * 60 * 1000;

    const articles = [
      makeArticle('eligible-1', 'Eligible One', now - 2 * day),
      makeArticle('old-15d', 'Old Fifteen Days', now - 15 * day),
      makeArticle('read-95', 'Already Read', now - 1 * day),
      makeArticle('archived-1', 'Archived', now - 1 * day),
      makeArticle('hidden-1', 'Not Interested', now - 1 * day),
    ];

    const states: Record<string, ReadingState> = {
      'read-95': {
        itemId: 'read-95',
        itemType: 'article',
        feedId: 'f1',
        readPercentage: 95,
        isSaved: false,
        isArchived: false,
        isNotInterested: false,
        isSavedTs: 0,
        isArchivedTs: 0,
        isNotInterestedTs: 0,
        updatedAt: now,
      },
      'archived-1': {
        itemId: 'archived-1',
        itemType: 'article',
        feedId: 'f1',
        readPercentage: 0,
        isSaved: false,
        isArchived: true,
        isNotInterested: false,
        isSavedTs: 0,
        isArchivedTs: now,
        isNotInterestedTs: 0,
        updatedAt: now,
      },
      'hidden-1': {
        itemId: 'hidden-1',
        itemType: 'article',
        feedId: 'f1',
        readPercentage: 0,
        isSaved: false,
        isArchived: false,
        isNotInterested: true,
        isSavedTs: 0,
        isArchivedTs: 0,
        isNotInterestedTs: now,
        updatedAt: now,
      },
    };

    const eligible = filterEligibleArticlesForClustering(articles, states, now);
    expect(eligible.map((a) => a.id)).toEqual(['eligible-1']);
  });

  it('runs UPGMA, drops singletons, generates concise c-TF-IDF topic labels, and preserves medoidTitle', () => {
    const now = 10_000;
    const articles = [
      makeArticle(
        'rust-1',
        'Rust Borrow Checker Edge Cases',
        100,
        'Understanding lifetimes and mutable borrows in Rust'
      ),
      makeArticle(
        'rust-2',
        'Rust Ownership & Lifetimes Guide',
        200,
        'Ownership rules and lifetimes in Rust programs'
      ), // medoid (middle between rust-1 and rust-3)
      makeArticle(
        'rust-3',
        'Async Rust Pinning Explained',
        300,
        'Working with lifetimes and Pin in async Rust'
      ),
      makeArticle('bio-1', 'CRISPR Gene Editing Advances', 400, 'Clinical gene editing trials'),
      makeArticle('bio-2', 'mRNA Vaccine Delivery Lipids', 500, 'Lipid nanoparticles for gene editing'),
      makeArticle('solo-1', 'Unrelated Music Theory Notes', 600),
    ];

    // Vectors in 3D space (normalized inside UPGMA):
    // rust-2 sits at angle 0 (center of rust cluster), rust-1 & rust-3 within threshold
    const embeddings: Record<string, number[]> = {
      'rust-1': normalizeL2([0.92, 0.39, 0]),
      'rust-2': normalizeL2([1.0, 0, 0]),
      'rust-3': normalizeL2([0.92, -0.39, 0]),
      'bio-1': normalizeL2([0, 0.98, 0.2]),
      'bio-2': normalizeL2([0, 0.9, 0.43]),
      'solo-1': normalizeL2([0, 0, 1]),
    };

    const result = clusterArticlesUpgma(articles, embeddings, {
      threshold: CLUSTER_DISTANCE_THRESHOLD,
      now,
    });

    expect(result.updatedAt).toBe(now);
    expect(result.clusters).toHaveLength(2);

    const bioCluster = result.clusters.find((c) => c.articleIds.includes('bio-1'));
    const rustCluster = result.clusters.find((c) => c.articleIds.includes('rust-1'));

    expect(bioCluster?.articleIds.sort()).toEqual(['bio-1', 'bio-2']);
    expect(bioCluster?.label).toContain('Gene Editing');
    expect(rustCluster?.medoidTitle).toBe('Rust Ownership & Lifetimes Guide');
    expect(rustCluster?.label).toContain('Rust');
    expect(rustCluster?.label).not.toBe('Rust Ownership & Lifetimes Guide');
    expect(rustCluster?.keywords?.length).toBeGreaterThan(0);
    expect(rustCluster?.articleIds.sort()).toEqual(['rust-1', 'rust-2', 'rust-3']);
    // Singleton 'solo-1' must not form a cluster
    expect(result.clusters.some((c) => c.articleIds.includes('solo-1'))).toBe(false);
  });

  it('mitigates shared embedding anisotropy via batch mean-centering when N >= 8', () => {
    const now = 20_000;
    // Simulate BGE-like anisotropic vectors sharing a large common bias component (dim 0)
    // Raw cosine similarity between Topic A and Topic B is ~0.72 (dist ~0.28 < 0.50),
    // which would wrongly merge without mean-centering!
    const bias = 1.6;
    const rawVectors: Record<string, number[]> = {
      a1: normalizeL2([bias, 1.0, 0.0, 0.0]),
      a2: normalizeL2([bias, 0.95, 0.1, 0.0]),
      a3: normalizeL2([bias, 0.98, -0.05, 0.0]),
      b1: normalizeL2([bias, 0.0, 1.0, 0.0]),
      b2: normalizeL2([bias, 0.05, 0.97, 0.0]),
      b3: normalizeL2([bias, -0.05, 0.96, 0.0]),
      c1: normalizeL2([bias, 0.0, 0.0, 1.0]),
      c2: normalizeL2([bias, 0.0, 0.05, 0.98]),
    };

    const centered = centerEmbeddings(Object.values(rawVectors));
    expect(centered).toHaveLength(8);

    const articles = [
      makeArticle('a1', 'Kubernetes Pod Scheduling', now - 100),
      makeArticle('a2', 'Kubernetes Autoscaling Policies', now - 200),
      makeArticle('a3', 'Kubernetes Ingress Controllers', now - 300),
      makeArticle('b1', 'Sourdough Fermentation Science', now - 400),
      makeArticle('b2', 'Sourdough Hydration Ratios', now - 500),
      makeArticle('b3', 'Sourdough Starter Maintenance', now - 600),
      makeArticle('c1', 'Federal Reserve Rate Policy', now - 700),
      makeArticle('c2', 'Treasury Yield Curve Shifts', now - 800),
    ];

    const result = clusterArticlesUpgma(articles, rawVectors, { now });
    expect(result.clusters).toHaveLength(3);
    expect(result.clusters.find((c) => c.articleIds.includes('a1'))?.articleIds.sort()).toEqual([
      'a1',
      'a2',
      'a3',
    ]);
    expect(result.clusters.find((c) => c.articleIds.includes('b1'))?.articleIds.sort()).toEqual([
      'b1',
      'b2',
      'b3',
    ]);
    expect(result.clusters.find((c) => c.articleIds.includes('c1'))?.articleIds.sort()).toEqual([
      'c1',
      'c2',
    ]);
  });

  it('runs only on macOS desktop, stores embeddings outside Syncthing, caches vectors, and writes clusters.json', async () => {
    const now = Date.now();
    const android = new BrowserFallbackAdapter('android', false);
    const skippedAndroid = await runMacClustering(android, { now });
    expect(skippedAndroid.skipped).toBe(true);
    expect(skippedAndroid.reason).toBe('not_mac_desktop');

    const macDesktop = new BrowserFallbackAdapter('mac', true);
    const articles = [
      makeArticle('a1', 'SQLite WAL Internals', now - 1000),
      makeArticle('a2', 'SQLite Page Cache Tuning', now - 500),
      makeArticle('a3', 'Baking Sourdough Bread', now - 200),
    ];
    useRssStore.getState().setArticles(articles);

    const workerSpy = vi.fn(async (req) => ({
      requestId: req.requestId,
      ok: true as const,
      newEmbeddings: {
        a1: [1, 0, 0],
        a2: [0.98, 0.2, 0],
        a3: [0, 0, 1],
      },
      clusterFile: clusterArticlesUpgma(
        req.eligibleArticles,
        {
          ...req.cachedEmbeddings,
          a1: [1, 0, 0],
          a2: [0.98, 0.2, 0],
          a3: [0, 0, 1],
        },
        { now }
      ),
      modelId: CLUSTER_MODEL_ID,
    }));

    const first = await runMacClustering(macDesktop, {
      now,
      workerExecutor: workerSpy,
    });

    expect(first.skipped).toBe(false);
    expect(first.embeddedNewCount).toBe(3);
    expect(first.clusterFile?.clusters).toHaveLength(1);
    expect(first.clusterFile?.clusters[0].articleIds.sort()).toEqual(['a1', 'a2']);

    // Embeddings live ONLY in local app data (outside Syncthing), NOT in Syncthing VFS
    expect(await macDesktop.readTextFile(EMBEDDINGS_CACHE_FILE)).toBeNull();
    const cached = await loadEmbeddingsCache(macDesktop);
    expect(Object.keys(cached).sort()).toEqual(['a1', 'a2', 'a3']);

    // clusters.json IS written to Syncthing folder & loaded into Zustand
    const rawClusters = await macDesktop.readTextFile('clusters.json');
    expect(rawClusters).not.toBeNull();
    expect(useRssStore.getState().clusters?.clusters).toHaveLength(1);

    // Second run uses cached embeddings without re-embedding existing articles
    const workerSpy2 = vi.fn(async (req) => ({
      requestId: req.requestId,
      ok: true as const,
      newEmbeddings: {},
      clusterFile: clusterArticlesUpgma(req.eligibleArticles, req.cachedEmbeddings, { now }),
      modelId: CLUSTER_MODEL_ID,
    }));

    const second = await runMacClustering(macDesktop, {
      now: now + 1000,
      workerExecutor: workerSpy2,
    });
    expect(second.embeddedNewCount).toBe(0);
    expect(workerSpy2.mock.calls[0][0].itemsToEmbed).toEqual([]);
  });

  it('renders synced clusters.json on Android passively in Inbox Clustered View while excluding PDFs', async () => {
    const now = Date.now();
    const adapter = new BrowserFallbackAdapter('android', false);
    vi.spyOn(adapter, 'httpGet').mockResolvedValue({ status: 304, body: '', headers: {} });

    await adapter.writeTextFile(
      'feeds.json',
      JSON.stringify([{ id: 'f1', url: 'https://example.com/rss.xml', title: 'Feed', lastPolledAt: now }])
    );
    await adapter.writeTextFile(
      'articles/a1.json',
      JSON.stringify(makeArticle('a1', 'Distributed Consensus Part 1', now - 2000))
    );
    await adapter.writeTextFile(
      'articles/a2.json',
      JSON.stringify(makeArticle('a2', 'Distributed Consensus Part 2', now - 1000))
    );
    adapter.writeBinaryFile('pdfs/book.pdf', new TextEncoder().encode('%PDF-1.4 book'), now);
    await adapter.writeTextFile(
      'clusters.json',
      JSON.stringify({
        updatedAt: now,
        clusters: [
          {
            id: 'cluster-a1',
            label: 'Distributed Consensus Topic',
            articleIds: ['a1', 'a2'],
          },
        ],
      })
    );

    // Inject Android adapter into store hydration flow via App
    const platformModule = await import('../platform');
    vi.spyOn(platformModule, 'getPlatformAdapter').mockReturnValue(adapter);

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('Distributed Consensus Part 1')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /Clustered/i }));

    expect(
      screen.getByRole('heading', { level: 3, name: 'Distributed Consensus Topic' })
    ).toBeInTheDocument();
    expect(screen.getAllByTitle('Filter by topic Distributed Consensus Topic')).toHaveLength(2);
    expect(screen.getByText('2 related')).toBeInTheDocument();
    // PDF stays out of topic clusters (shown under Other Items)
    const otherSection = screen.getByText('Other Items').parentElement!;
    expect(within(otherSection).getByText('book')).toBeInTheDocument();

    vi.restoreAllMocks();
  });

  it('filters Inbox and Saved views by Topic via FilterBar dropdown and clickable ArticleCard topic pills', async () => {
    const now = Date.now();
    const adapter = new BrowserFallbackAdapter('android', false);
    vi.spyOn(adapter, 'httpGet').mockResolvedValue({ status: 304, body: '', headers: {} });

    await adapter.writeTextFile(
      'feeds.json',
      JSON.stringify([{ id: 'f1', url: 'https://example.com/rss.xml', title: 'Tech Feed', lastPolledAt: now }])
    );
    await adapter.writeTextFile(
      'articles/rust-1.json',
      JSON.stringify(makeArticle('rust-1', 'Rust Borrow Checker Edge Cases', now - 1000))
    );
    await adapter.writeTextFile(
      'articles/rust-2.json',
      JSON.stringify(makeArticle('rust-2', 'Async Rust Pinning Explained', now - 2000))
    );
    await adapter.writeTextFile(
      'articles/db-1.json',
      JSON.stringify(makeArticle('db-1', 'SQLite WAL Internals', now - 3000))
    );
    await adapter.writeTextFile(
      'articles/db-2.json',
      JSON.stringify(makeArticle('db-2', 'SQLite Page Cache Tuning', now - 4000))
    );
    await adapter.writeTextFile(
      'articles/solo-1.json',
      JSON.stringify(makeArticle('solo-1', 'Weekend Sourdough Notes', now - 5000))
    );
    await adapter.writeTextFile(
      'clusters.json',
      JSON.stringify({
        updatedAt: now,
        clusters: [
          {
            id: 'cluster-rust-1',
            label: 'Rust · Lifetimes',
            articleIds: ['rust-1', 'rust-2'],
            keywords: ['Rust', 'Lifetimes'],
          },
          {
            id: 'cluster-db-1',
            label: 'SQLite · Page Cache',
            articleIds: ['db-1', 'db-2'],
            keywords: ['SQLite', 'Page Cache'],
          },
        ],
      })
    );

    const platformModule = await import('../platform');
    vi.spyOn(platformModule, 'getPlatformAdapter').mockReturnValue(adapter);

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('Rust Borrow Checker Edge Cases')).toBeInTheDocument();
    });

    // Click Topic dropdown in FilterBar and select 'SQLite · Page Cache'
    fireEvent.click(screen.getByRole('button', { name: /Topic/i }));
    const topicDialog = screen.getByRole('dialog', { name: 'Filter by topic' });
    fireEvent.click(within(topicDialog).getByLabelText(/SQLite · Page Cache/i));

    expect(screen.getByText('Topic: SQLite · Page Cache')).toBeInTheDocument();
    expect(screen.getByText('SQLite WAL Internals')).toBeInTheDocument();
    expect(screen.getByText('SQLite Page Cache Tuning')).toBeInTheDocument();
    expect(screen.queryByText('Rust Borrow Checker Edge Cases')).not.toBeInTheDocument();
    expect(screen.queryByText('Weekend Sourdough Notes')).not.toBeInTheDocument();

    // Clear filters -> all articles return
    fireEvent.click(screen.getByRole('button', { name: /Clear all/i }));
    expect(screen.getByText('Rust Borrow Checker Edge Cases')).toBeInTheDocument();
    expect(screen.getByText('Weekend Sourdough Notes')).toBeInTheDocument();

    // Click topic pill directly on an ArticleCard
    fireEvent.click(screen.getAllByTitle('Filter by topic Rust · Lifetimes')[0]);
    expect(screen.getByText('Topic: Rust · Lifetimes')).toBeInTheDocument();
    expect(screen.getByText('Rust Borrow Checker Edge Cases')).toBeInTheDocument();
    expect(screen.queryByText('SQLite WAL Internals')).not.toBeInTheDocument();

    vi.restoreAllMocks();
  });

  it('supports auto-clustering toggle and stopping an in-progress clustering job on macOS', async () => {
    const now = Date.now();
    const macDesktop = new BrowserFallbackAdapter('mac', true);
    const articles = [
      makeArticle('a1', 'SQLite WAL Internals', now - 1000),
      makeArticle('a2', 'SQLite Page Cache Tuning', now - 500),
    ];
    useRssStore.getState().setArticles(articles);

    // Disable auto-clustering -> automatic run skips while manual start still executes
    setAutoClusteringEnabled(false);
    expect(isAutoClusteringEnabled()).toBe(false);

    const workerCalls = vi.fn();
    const autoResult = await runMacClustering(macDesktop, {
      now,
      workerExecutor: async (req) => {
        workerCalls(req);
        return {
          requestId: req.requestId,
          ok: true,
          newEmbeddings: {},
          clusterFile: { updatedAt: now, clusters: [] },
          modelId: CLUSTER_MODEL_ID,
        };
      },
    });
    expect(autoResult.skipped).toBe(true);
    expect(autoResult.reason).toBe('auto_disabled');
    expect(workerCalls).not.toHaveBeenCalled();

    // Start manually -> triggers worker and can be stopped mid-flight via stopMacClustering()
    let resolvePendingWorker: (val: {
      requestId: number;
      ok: true;
      newEmbeddings: Record<string, number[]>;
      clusterFile: { updatedAt: number; clusters: [] };
      modelId: string;
    }) => void = () => {};

    const pendingPromise = runMacClustering(macDesktop, {
      now,
      manual: true,
      workerExecutor: (req) =>
        new Promise((resolve) => {
          workerCalls(req);
          resolvePendingWorker = resolve;
        }),
    });

    await waitFor(() => {
      expect(useRssStore.getState().isClusteringRunning).toBe(true);
    });

    expect(stopMacClustering()).toBe(true);
    expect(useRssStore.getState().isClusteringRunning).toBe(false);

    resolvePendingWorker({
      requestId: 1,
      ok: true,
      newEmbeddings: { a1: [1, 0], a2: [1, 0] },
      clusterFile: { updatedAt: now, clusters: [] },
      modelId: CLUSTER_MODEL_ID,
    });
    const cancelledResult = await pendingPromise;
    expect(cancelledResult.skipped).toBe(true);
    expect(cancelledResult.reason).toBe('cancelled');
  });

  it('renders Start Clustering, Stop Clustering, and Auto-clustering toggle in Feeds Manager only on macOS desktop', async () => {
    const now = Date.now();
    const macDesktop = new BrowserFallbackAdapter('mac', true);
    await macDesktop.writeTextFile(
      'feeds.json',
      JSON.stringify([
        { id: 'f1', url: 'https://example.com/rss.xml', title: 'Example', lastPolledAt: now },
      ])
    );

    const platformModule = await import('../platform');
    vi.spyOn(platformModule, 'getPlatformAdapter').mockReturnValue(macDesktop);

    render(<App />);
    await waitFor(() => {
      expect(useRssStore.getState().isInitialized).toBe(true);
    });

    fireEvent.click(screen.getByRole('button', { name: /^Feeds/i }));

    expect(screen.getByText('Topic Clustering (macOS)')).toBeInTheDocument();
    const startBtn = screen.getByRole('button', { name: /Start Clustering/i });
    const stopBtn = screen.getByRole('button', { name: /Stop Clustering/i });
    const autoSwitch = screen.getByRole('switch', { name: /Auto-clustering/i });

    expect(startBtn).toBeEnabled();
    expect(stopBtn).toBeDisabled();
    expect(autoSwitch).toHaveAttribute('aria-checked', 'true');

    fireEvent.click(autoSwitch);
    expect(autoSwitch).toHaveAttribute('aria-checked', 'false');
    expect(isAutoClusteringEnabled()).toBe(false);
    expect(screen.getByText(/Auto-clustering paused/i)).toBeInTheDocument();

    fireEvent.click(autoSwitch);
    expect(autoSwitch).toHaveAttribute('aria-checked', 'true');
    expect(isAutoClusteringEnabled()).toBe(true);

    // Simulate in-progress clustering state -> Start disables and Stop enables & cancels
    useRssStore.getState().setClusteringRunning(true);
    await waitFor(() => {
      expect(startBtn).toBeDisabled();
      expect(stopBtn).toBeEnabled();
    });

    fireEvent.click(stopBtn);
    expect(useRssStore.getState().isClusteringRunning).toBe(false);
    expect(screen.getByText(/Stopped clustering\./i)).toBeInTheDocument();

    vi.restoreAllMocks();
  });

  it('widens clustering eligibility beyond 14 days when recent unread articles are sparse', async () => {
    const now = 1_765_000_000_000;
    const day = 24 * 60 * 60 * 1000;

    // 1 recent article + 2 older unread articles (e.g. slower blogs), plus archived/read items
    const sparseArticles = [
      makeArticle('recent-1', 'SQLite Query Planner Basics', now - 2 * day),
      makeArticle('old-25d', 'SQLite WAL Checkpointing Deep Dive', now - 25 * day),
      makeArticle('old-45d', 'Baking Sourdough Starter Guide', now - 45 * day),
      makeArticle('old-archived', 'Old Archived Post', now - 20 * day),
      makeArticle('old-read', 'Old Already Read Post', now - 20 * day),
    ];
    const states: Record<string, ReadingState> = {
      'old-archived': {
        itemId: 'old-archived',
        itemType: 'article',
        feedId: 'f1',
        readPercentage: 0,
        isSaved: false,
        isArchived: true,
        isNotInterested: false,
        isSavedTs: 0,
        isArchivedTs: now,
        isNotInterestedTs: 0,
        updatedAt: now,
      },
      'old-read': {
        itemId: 'old-read',
        itemType: 'article',
        feedId: 'f1',
        readPercentage: 95,
        isSaved: false,
        isArchived: false,
        isNotInterested: false,
        isSavedTs: 0,
        isArchivedTs: 0,
        isNotInterestedTs: 0,
        updatedAt: now,
      },
    };

    const selected = selectArticlesForClustering(sparseArticles, states, now);
    expect(selected.map((a) => a.id)).toEqual(['recent-1', 'old-25d', 'old-45d']);

    // When >= CLUSTER_FALLBACK_MIN_ARTICLES exist in last 14 days, stay within the 14-day window
    const manyRecent = Array.from({ length: CLUSTER_FALLBACK_MIN_ARTICLES }, (_, idx) =>
      makeArticle(`r-${idx}`, `Recent Article ${idx}`, now - (idx + 1) * 1000)
    );
    const oldExtra = makeArticle('old-extra', 'Older Excluded Post', now - 30 * day);
    const recentOnly = selectArticlesForClustering([...manyRecent, oldExtra], {}, now);
    expect(recentOnly).toHaveLength(CLUSTER_FALLBACK_MIN_ARTICLES);
    expect(recentOnly.some((a) => a.id === 'old-extra')).toBe(false);

    // End-to-end runMacClustering includes older unread articles when recent count < 2
    const macDesktop = new BrowserFallbackAdapter('mac', true);
    useRssStore.getState().setArticles(sparseArticles);
    useRssStore.getState().setArticleStates(states);

    const result = await runMacClustering(macDesktop, {
      now,
      manual: true,
      workerExecutor: async (req) => {
        const vectors: Record<string, number[]> = {
          'recent-1': [1, 0, 0],
          'old-25d': [0.99, 0.14, 0],
          'old-45d': [0, 0, 1],
        };
        return {
          requestId: req.requestId,
          ok: true,
          newEmbeddings: vectors,
          clusterFile: clusterArticlesUpgma(req.eligibleArticles, vectors, { now }),
          modelId: CLUSTER_MODEL_ID,
        };
      },
    });

    expect(result.skipped).toBe(false);
    expect(result.reason).toBeUndefined();
    expect(result.eligibleCount).toBe(3);
    expect(result.embeddedNewCount).toBe(3);
    expect(result.clusterFile?.clusters).toHaveLength(1);
    expect(result.clusterFile?.clusters[0].articleIds).toEqual(['recent-1', 'old-25d']);
  });

  it('shows a topic on every article card and ReaderView across Inbox, In Progress, Saved, and Archived without top chronological topic fields', async () => {
    const now = Date.now();
    const macDesktop = new BrowserFallbackAdapter('mac', true);
    vi.spyOn(macDesktop, 'httpGet').mockResolvedValue({ status: 304, body: '', headers: {} });

    await macDesktop.writeTextFile(
      'feeds.json',
      JSON.stringify([
        { id: 'f1', url: 'https://example.com/rss.xml', title: 'Tech Feed', lastPolledAt: now },
      ])
    );
    await macDesktop.writeTextFile(
      'articles/a1.json',
      JSON.stringify(makeArticle('a1', 'SQLite WAL Checkpointing', now - 1000))
    );
    await macDesktop.writeTextFile(
      'articles/a2.json',
      JSON.stringify(makeArticle('a2', 'SQLite Page Cache Sizing', now - 2000))
    );
    await macDesktop.writeTextFile(
      'articles/solo.json',
      JSON.stringify(makeArticle('solo', 'Sourdough Fermentation Notes', now - 3000))
    );
    await macDesktop.writeTextFile(
      'articles/saved-only.json',
      JSON.stringify(makeArticle('saved-only', 'Kubernetes Autoscaling Policies', now - 4000))
    );
    await macDesktop.writeTextFile(
      'articles/archived-only.json',
      JSON.stringify(makeArticle('archived-only', 'PostgreSQL Vacuum Tuning', now - 5000))
    );

    await macDesktop.writeTextFile(
      'state/mac.ndjson',
      [
        JSON.stringify({ articleId: 'solo', feedId: 'f1', readPercentage: 40, ts: now - 500 }),
        JSON.stringify({ articleId: 'saved-only', feedId: 'f1', isSaved: true, readPercentage: 95, ts: now - 400 }),
        JSON.stringify({ articleId: 'archived-only', feedId: 'f1', isArchived: true, ts: now - 300 }),
      ].join('\n') + '\n'
    );

    const platformModule = await import('../platform');
    vi.spyOn(platformModule, 'getPlatformAdapter').mockReturnValue(macDesktop);

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('SQLite WAL Checkpointing')).toBeInTheDocument();
    });

    // Simulate clustering finishing while Inbox remains in default chronological view
    await runMacClustering(macDesktop, {
      now,
      manual: true,
      workerExecutor: async (req) => {
        const vectors: Record<string, number[]> = {
          a1: [1, 0, 0],
          a2: [0.99, 0.14, 0],
          solo: [0, 0, 1],
        };
        return {
          requestId: req.requestId,
          ok: true,
          newEmbeddings: vectors,
          clusterFile: clusterArticlesUpgma(req.eligibleArticles, vectors, { now }),
          modelId: CLUSTER_MODEL_ID,
        };
      },
    });

    // Chronological view must NOT show the top "Cluster topics" filter strip
    expect(screen.queryByRole('region', { name: 'Cluster topics' })).not.toBeInTheDocument();
    expect(screen.queryByText('Cluster topics:')).not.toBeInTheDocument();

    const clusterTopicLabel = useRssStore.getState().clusters!.clusters[0].label;

    // Clustered articles in Inbox show the cluster topic pill
    expect(screen.getAllByTitle(`Filter by topic ${clusterTopicLabel}`)).toHaveLength(2);

    // Unclustered/singleton article in Inbox ALSO shows its own topic pill
    const soloCard = screen.getByText('Sourdough Fermentation Notes').closest('article')!;
    const soloTopicBtn = within(soloCard).getByTitle(/^Filter by topic /);
    expect(soloTopicBtn).toHaveTextContent(/Sourdough/i);

    // Clicking the singleton topic pill on the card filters Inbox via FilterBar
    fireEvent.click(soloTopicBtn);
    expect(screen.getByText('Sourdough Fermentation Notes')).toBeInTheDocument();
    expect(screen.queryByText('SQLite WAL Checkpointing')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Clear all/i }));

    // In Progress shows topic on its article panel
    const nav = screen.getByRole('navigation', { name: 'Primary navigation' });
    fireEvent.click(within(nav).getByRole('button', { name: /In Progress/ }));
    const inProgressCard = screen.getByText('Sourdough Fermentation Notes').closest('article')!;
    expect(within(inProgressCard).getByTitle(/^Filter by topic /)).toHaveTextContent(/Sourdough/i);

    // Saved shows topic on read+saved article panel
    fireEvent.click(within(nav).getByRole('button', { name: /Saved/ }));
    const savedCard = screen.getByText('Kubernetes Autoscaling Policies').closest('article')!;
    expect(within(savedCard).getByTitle(/^Filter by topic /)).toHaveTextContent(/Kubernetes/i);

    // Archived shows topic on archived article panel inside Feeds -> Archived dropdown
    fireEvent.click(within(nav).getByRole('button', { name: /Feeds/ }));
    const archivedToggle = screen.getByRole('button', { name: /Archived \(1\)/ });
    expect(archivedToggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(archivedToggle);
    const archivedCard = screen.getByText('PostgreSQL Vacuum Tuning').closest('article')!;
    expect(within(archivedCard).getByTitle(/^Filter by topic /)).toHaveTextContent(/PostgreSQL/i);

    // Opening an article shows the topic tag inside the ReaderView panel too
    fireEvent.click(screen.getByText('PostgreSQL Vacuum Tuning'));
    await waitFor(() => {
      expect(screen.getByTestId('reader-content')).toBeInTheDocument();
    });
    expect(
      within(screen.getByTestId('reader-content')).getByTitle(/^Filter by topic /)
    ).toHaveTextContent(/PostgreSQL/i);

    vi.restoreAllMocks();
  });

  it('prevents low-coherence chaining, orders cluster articles by relevance, and prefers shared terms for labels', () => {
    const now = 50_000;
    const articles = [
      makeArticle(
        'db-core-1',
        'SQLite WAL Internals',
        100,
        'Write-ahead logging checkpoints in SQLite databases'
      ),
      makeArticle(
        'db-core-2',
        'SQLite Page Cache Architecture',
        200,
        'B-tree pages and SQLite pager memory management'
      ),
      makeArticle(
        'db-peripheral',
        'SQLite Lock Contention Notes',
        500, // Newer, but slightly farther from core pair than core-1/core-2 are to each other
        'Busy handler retries and benchmark telemetry telemetry telemetry telemetry telemetry'
      ),
      makeArticle(
        'bridge-outlier',
        'Distributed Raft Snapshot Storage',
        600,
        'Consensus snapshots with occasional local disk writes'
      ),
    ];

    // db-core-1 and db-core-2 sit close together (~0.985 sim).
    // db-peripheral is relevant to both (~0.76 sim) -> joins cluster, sorted after core pair.
    // bridge-outlier has sim ~0.58 to db-core-1 (close enough to tempt chaining),
    // but sim < 0.35 to db-core-2 / db-peripheral -> MUST be rejected by coherence constraints!
    const embeddings: Record<string, number[]> = {
      'db-core-1': normalizeL2([0.99, 0.14, 0]),
      'db-core-2': normalizeL2([0.99, -0.14, 0]),
      'db-peripheral': normalizeL2([0.76, 0.0, 0.65]),
      'bridge-outlier': normalizeL2([0.52, 0.72, -0.46]),
    };

    const result = clusterArticlesUpgma(articles, embeddings, { now });
    expect(result.clusters).toHaveLength(1);
    const cluster = result.clusters[0];

    // bridge-outlier must NOT be chained into the cluster
    expect(cluster.articleIds).not.toContain('bridge-outlier');
    expect(cluster.articleIds).toHaveLength(3);

    // Most central/relevant articles to the cluster come before the peripheral (even though newer) article
    expect(cluster.articleIds[2]).toBe('db-peripheral');
    expect(cluster.articleIds.slice(0, 2).sort()).toEqual(['db-core-1', 'db-core-2']);

    // Shared term "SQLite" across all 3 articles beats single-article repeated "telemetry"
    expect(cluster.label).toContain('SQLite');
    expect(cluster.label.toLowerCase()).not.toContain('telemetry');
  });

  it('supports deleteAllClusters and redoMacClustering with clean re-embedding', async () => {
    const now = Date.now();
    const macDesktop = new BrowserFallbackAdapter('mac', true);
    const android = new BrowserFallbackAdapter('android', false);

    const articles = [
      makeArticle('a1', 'SQLite WAL Internals', now - 1000),
      makeArticle('a2', 'SQLite Page Cache Tuning', now - 500),
      makeArticle('a3', 'Baking Sourdough Bread', now - 200),
    ];
    useRssStore.getState().setArticles(articles);

    const firstResult = await runMacClustering(macDesktop, {
      now,
      manual: true,
      workerExecutor: async (req) => ({
        requestId: req.requestId,
        ok: true,
        newEmbeddings: {
          a1: [1, 0, 0],
          a2: [0.99, 0.14, 0],
          a3: [0, 0, 1],
        },
        clusterFile: clusterArticlesUpgma(
          req.eligibleArticles,
          { a1: [1, 0, 0], a2: [0.99, 0.14, 0], a3: [0, 0, 1] },
          { now }
        ),
        modelId: CLUSTER_MODEL_ID,
      }),
    });
    expect(firstResult.clusterFile?.clusters).toHaveLength(1);
    expect(Object.keys(await loadEmbeddingsCache(macDesktop)).sort()).toEqual(['a1', 'a2', 'a3']);

    // Redo on Android must skip without wiping synced clusters
    const androidRedo = await redoMacClustering(android, { now: now + 100 });
    expect(androidRedo.skipped).toBe(true);
    expect(androidRedo.reason).toBe('not_mac_desktop');

    // deleteAllClusters clears clusters.json, Zustand store, and embeddings.json
    const cleared = await deleteAllClusters(macDesktop, { now: now + 200 });
    expect(cleared.clusters).toEqual([]);
    expect(useRssStore.getState().clusters?.clusters).toEqual([]);
    expect(JSON.parse((await macDesktop.readTextFile('clusters.json'))!).clusters).toEqual([]);
    expect(await loadEmbeddingsCache(macDesktop)).toEqual({});

    // Populate stale cluster + stale embeddings, then call redoMacClustering -> forces clean re-embed
    await macDesktop.writeTextFile(
      'clusters.json',
      JSON.stringify({
        updatedAt: now + 300,
        clusters: [{ id: 'cluster-stale', label: 'Stale', articleIds: ['a1', 'a3'] }],
      })
    );
    const redoWorkerSpy = vi.fn(async (req) => {
      const vectors: Record<string, number[]> = {
        a1: [1, 0, 0],
        a2: [0.98, 0.2, 0],
        a3: [0, 0, 1],
      };
      return {
        requestId: req.requestId,
        ok: true as const,
        newEmbeddings: vectors,
        clusterFile: clusterArticlesUpgma(req.eligibleArticles, vectors, { now: now + 400 }),
        modelId: CLUSTER_MODEL_ID,
      };
    });

    const redoResult = await redoMacClustering(macDesktop, {
      now: now + 400,
      workerExecutor: redoWorkerSpy,
    });
    expect(redoResult.skipped).toBe(false);
    expect(redoResult.embeddedNewCount).toBe(3);
    expect(
      redoWorkerSpy.mock.calls[0][0].itemsToEmbed.map((item: { id: string }) => item.id).sort()
    ).toEqual([
      'a1',
      'a2',
      'a3',
    ]);
    expect(redoResult.clusterFile?.clusters).toHaveLength(1);
    expect(redoResult.clusterFile?.clusters[0].articleIds.sort()).toEqual(['a1', 'a2']);
  });

  it('provides Delete All Clusters and Redo Clustering options in Feeds Manager and Inbox Clustered View on macOS', async () => {
    const now = Date.now();
    const macDesktop = new BrowserFallbackAdapter('mac', true);
    vi.spyOn(macDesktop, 'httpGet').mockResolvedValue({ status: 304, body: '', headers: {} });

    await macDesktop.writeTextFile(
      'feeds.json',
      JSON.stringify([
        { id: 'f1', url: 'https://example.com/rss.xml', title: 'Tech Feed', lastPolledAt: now },
      ])
    );
    await macDesktop.writeTextFile(
      'articles/a1.json',
      JSON.stringify(makeArticle('a1', 'SQLite WAL Internals', now - 1000))
    );
    await macDesktop.writeTextFile(
      'articles/a2.json',
      JSON.stringify(makeArticle('a2', 'SQLite Page Cache Tuning', now - 2000))
    );
    await macDesktop.writeTextFile(
      'clusters.json',
      JSON.stringify({
        updatedAt: now,
        clusters: [
          {
            id: 'cluster-a1',
            label: 'SQLite',
            articleIds: ['a1', 'a2'],
          },
        ],
      })
    );

    const platformModule = await import('../platform');
    vi.spyOn(platformModule, 'getPlatformAdapter').mockReturnValue(macDesktop);

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('SQLite WAL Internals')).toBeInTheDocument();
    });

    // Switch to Clustered view -> shows Redo Clustering and Delete All Clusters
    fireEvent.click(screen.getByRole('button', { name: /Clustered/i }));
    expect(screen.getByRole('heading', { level: 3, name: 'SQLite' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Redo Clustering/i })).toBeEnabled();
    const inboxDeleteBtn = screen.getByRole('button', { name: /Delete All Clusters/i });
    expect(inboxDeleteBtn).toBeEnabled();

    // Delete all clusters from Clustered view -> clears cluster section and updates disk
    fireEvent.click(inboxDeleteBtn);
    await waitFor(() => {
      expect(screen.queryByRole('heading', { level: 3, name: 'SQLite' })).not.toBeInTheDocument();
    });
    expect(screen.getByText(/No topic clusters available yet\./i)).toBeInTheDocument();
    expect(JSON.parse((await macDesktop.readTextFile('clusters.json'))!).clusters).toEqual([]);

    // Navigate to Feeds Manager -> verifies Redo Clustering and Delete All Clusters buttons exist
    const nav = screen.getByRole('navigation', { name: 'Primary navigation' });
    fireEvent.click(within(nav).getByRole('button', { name: /^Feeds/i }));
    expect(screen.getByRole('button', { name: /Redo Clustering/i })).toBeEnabled();
    expect(screen.getByRole('button', { name: /Delete All Clusters/i })).toBeDisabled();

    vi.restoreAllMocks();
  });
});
