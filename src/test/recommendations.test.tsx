import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { getPlatformAdapter, resetPlatformAdapterForTests } from '../platform';
import { DiscoverTab } from '../components/DiscoverTab';
import { DashboardView } from '../components/DashboardView';
import {
  buildVisibleMix,
  computeBucketTargets,
  resetImpressionDedupeForTests,
  shouldLogImpressionToday,
} from '../services/recommendationsService';
import { isTelemetryStateEvent, useRssStore } from '../store/useRssStore';
import { loadStateFromDisk } from '../services/stateManager';
import type { RecommendationItem, RecommendationsManifest } from '../types/recommendations';

function makeItem(
  id: string,
  sourceGroup: '2iim' | 'tdd',
  bucket: 'core' | 'adjacent' | 'explore',
  score: number,
  domain = `${id}.example.com`,
  genreOrCluster = `Cluster-${id}`
): RecommendationItem {
  return {
    id,
    sourceGroup,
    sourceType: sourceGroup === 'tdd' ? 'tdd-digest' : '2iim-archive',
    bucket,
    title: `Title ${id}`,
    url: `https://${domain}/${id}`,
    domain,
    genreOrCluster,
    wordCount: sourceGroup === '2iim' ? 1200 : undefined,
    digestDate: sourceGroup === 'tdd' ? '2026-12-28' : undefined,
    score,
    reason: `Because you read ${genreOrCluster}`,
  };
}

function makeManifest(): RecommendationsManifest {
  return {
    version: 1,
    generatedAt: Date.now(),
    modelUpdatedAt: Date.now(),
    feedbackEventCount: 14,
    bucketMetrics: {
      core: { shown: 10, engaged: 6 },
      adjacent: { shown: 8, engaged: 4 },
      explore: { shown: 6, engaged: 2 },
    },
    sourceMetrics: {
      '2iim': { shown: 12, engaged: 6 },
      tdd: { shown: 12, engaged: 6 },
    },
    activeMix: [
      makeItem('a1', '2iim', 'core', 0.95),
      makeItem('a2', '2iim', 'adjacent', 0.85),
      makeItem('a3', 'tdd', 'core', 0.92),
      makeItem('a4', 'tdd', 'explore', 0.72),
    ],
    reservePool: [
      makeItem('r1', '2iim', 'core', 0.88),
      makeItem('r2', 'tdd', 'adjacent', 0.8),
      makeItem('r3', '2iim', 'explore', 0.7),
      makeItem('r4', 'tdd', 'core', 0.84),
    ],
  };
}

describe('recommendationsService', () => {
  beforeEach(() => {
    resetImpressionDedupeForTests();
    localStorage.clear();
  });

  it('computes balanced bucket targets across the familiar/exploratory slider', () => {
    const balanced = computeBucketTargets(12, 0.5);
    expect(balanced.core + balanced.adjacent + balanced.explore).toBe(12);
    expect(balanced.core).toBeGreaterThanOrEqual(balanced.explore);

    const exploratory = computeBucketTargets(12, 1.0);
    expect(exploratory.explore).toBeGreaterThan(balanced.explore);
    expect(exploratory.core).toBeLessThan(balanced.core);
  });

  it('promotes eligible reservePool items when an activeMix item is hidden or read', () => {
    const manifest = makeManifest();
    const visible = buildVisibleMix(
      manifest,
      {
        a1: {
          itemId: 'a1',
          itemType: 'article',
          feedId: '2iim-blogs',
          readPercentage: 0,
          isSaved: false,
          isArchived: false,
          isNotInterested: true,
          isDeleted: false,
          digestHidden: false,
          isSavedTs: 0,
          isArchivedTs: 0,
          isNotInterestedTs: 1,
          updatedAt: Date.now(),
        },
        a3: {
          itemId: 'a3',
          itemType: 'article',
          feedId: 'tdd-cat',
          readPercentage: 90,
          isSaved: false,
          isArchived: false,
          isNotInterested: false,
          isDeleted: false,
          digestHidden: false,
          isSavedTs: 0,
          isArchivedTs: 0,
          isNotInterestedTs: 0,
          updatedAt: Date.now(),
        },
      },
      { sourceFilter: 'both', balance: 0.5, targetSize: 4 }
    );

    const ids = visible.map((i) => i.id);
    expect(ids).not.toContain('a1');
    expect(ids).not.toContain('a3');
    expect(ids.some((id) => id.startsWith('r'))).toBe(true);
  });

  it('filters mix by sourceGroup', () => {
    const manifest = makeManifest();
    const onlyTdd = buildVisibleMix(manifest, {}, { sourceFilter: 'tdd', targetSize: 4 });
    expect(onlyTdd.length).toBeGreaterThan(0);
    expect(onlyTdd.every((i) => i.sourceGroup === 'tdd')).toBe(true);
  });

  it('deduplicates impressions once per calendar day per device', () => {
    const now = Date.UTC(2026, 11, 29, 10, 0, 0);
    expect(shouldLogImpressionToday('a1', 'mac', now)).toBe(true);
    expect(shouldLogImpressionToday('a1', 'mac', now)).toBe(false);
    expect(shouldLogImpressionToday('a1', 'android', now)).toBe(true);
  });
});

describe('telemetry StateEvent isolation', () => {
  it('identifies telemetry events and excludes them from folded articleStates', async () => {
    expect(isTelemetryStateEvent({ eventType: 'rec_impression' })).toBe(true);
    expect(isTelemetryStateEvent({ eventType: 'rec_open' })).toBe(true);
    expect(isTelemetryStateEvent({ eventType: 'rec_feedback' })).toBe(true);
    expect(isTelemetryStateEvent({ eventType: 'state' })).toBe(false);

    resetPlatformAdapterForTests();
    const adapter = getPlatformAdapter();
    localStorage.clear();
    useRssStore.getState().reset();

    useRssStore.getState().applyStateEvent({
      itemId: 'x1',
      eventType: 'rec_impression',
      recBucket: 'core',
      recSourceGroup: 'tdd',
      ts: 1000,
    });
    expect(useRssStore.getState().articleStates['x1']).toBeUndefined();

    await adapter.writeTextFile(
      'state/mac.ndjson',
      [
        JSON.stringify({
          itemId: 'x1',
          eventType: 'rec_impression',
          recBucket: 'core',
          recSourceGroup: 'tdd',
          ts: 1000,
        }),
        JSON.stringify({
          itemId: 'x1',
          eventType: 'rec_open',
          recBucket: 'core',
          recSourceGroup: 'tdd',
          ts: 2000,
        }),
      ].join('\n')
    );

    const folded = await loadStateFromDisk(adapter);
    expect(folded['x1']).toBeUndefined();
  });
});

describe('DiscoverTab & DashboardView integration', () => {
  beforeEach(() => {
    localStorage.clear();
    resetImpressionDedupeForTests();
    resetPlatformAdapterForTests();
    useRssStore.getState().reset();
  });

  it('renders empty guidance when recommendations.json is missing', async () => {
    render(<DiscoverTab onOpenArticle={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByText(/No recommendations generated yet/i)).toBeInTheDocument();
    });
  });

  it('loads recommendations.json, filters sources, and shuffles from reservePool', async () => {
    const adapter = getPlatformAdapter();
    const manifest = makeManifest();
    await adapter.writeTextFile('recommendations.json', JSON.stringify(manifest));

    render(<DiscoverTab onOpenArticle={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByText('Title a1')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('tab', { name: 'TDD.cat' }));
    await waitFor(() => {
      expect(screen.queryByText('Title a1')).not.toBeInTheDocument();
      expect(screen.getByText('Title a3')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /Shuffle Mix/i }));
    expect(useRssStore.getState().discoverShuffleSeed).toBe(1);
  });

  it('renders Discovery Health card on DashboardView when recommendations are loaded', () => {
    useRssStore.getState().setRecommendations(makeManifest());
    render(<DashboardView onOpenItem={vi.fn()} />);
    expect(screen.getByText('Discovery Health')).toBeInTheDocument();
    expect(screen.getByText('Bucket Engagement')).toBeInTheDocument();
    expect(screen.getByText('Source Balance')).toBeInTheDocument();
    expect(screen.getByText('6/10 (60%)')).toBeInTheDocument();
  });

  it('persists 2IIM blog to articles/ and marks In Progress on openBlog, and Saved on promoteBlogToSaved', async () => {
    const adapter = getPlatformAdapter();
    const blogEntry = {
      id: 'blog-journey-1',
      title: 'Journey Blog One',
      url: 'https://aeon.co/essays/journey-one',
      domain: 'aeon.co',
      author: 'Test Author',
      summary: 'Summary text',
      wordCount: 900,
      genre: 'Philosophy',
      sourcePostUrl: 'https://online.2iim.com/cat-exam/blogs/philosophy/',
      fetchedViaFreedium: false,
      fetchedAt: Date.now(),
    };
    await adapter.writeBlogItemAtomic(blogEntry.id, {
      id: blogEntry.id,
      title: blogEntry.title,
      url: blogEntry.url,
      author: blogEntry.author,
      sourceName: '2IIM Blogs — Philosophy',
      contentHtml: '<article><p>Cached body content for reading journey test.</p></article>',
      wordCount: blogEntry.wordCount,
      fetchedAt: blogEntry.fetchedAt,
    });

    await useRssStore.getState().openBlog(adapter, blogEntry);

    expect(useRssStore.getState().articles.some((a) => a.id === blogEntry.id)).toBe(true);
    expect(useRssStore.getState().articleStates[blogEntry.id]?.readPercentage).toBe(1);
    expect(await adapter.readTextFile(`articles/${blogEntry.id}.json`)).not.toBeNull();

    // Reset articles in memory to verify promoteBlogToSaved materializes from cached blog item too
    useRssStore.getState().reset();
    await useRssStore.getState().promoteBlogToSaved(adapter, blogEntry);
    expect(useRssStore.getState().articles.some((a) => a.id === blogEntry.id)).toBe(true);
    expect(useRssStore.getState().articleStates[blogEntry.id]?.isSaved).toBe(true);
  });
});
