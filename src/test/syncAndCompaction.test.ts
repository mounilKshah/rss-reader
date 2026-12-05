import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BrowserFallbackAdapter } from '../platform/browserAdapter';
import {
  ARTICLE_RETENTION_MS,
  COMPACT_INTERVAL_MS,
  COMPACT_MAX_LINES,
  DEFAULT_STIGNORE_CONTENT,
  PRUNE_INTERVAL_MS,
  appendStateEvent,
  compactDeviceStateLog,
  detectSyncConflicts,
  ensureStignore,
  loadStateFromDisk,
  pruneExpiredArticles,
  resetMaintenanceStateForTests,
  runSyncMaintenance,
} from '../services/stateManager';
import { useRssStore } from '../store/useRssStore';
import type { Article } from '../types/rss';

function makeArticle(id: string, publishedAt: number, feedId = 'f1'): Article {
  return {
    id,
    feedId,
    guid: id,
    url: `https://example.com/${id}`,
    title: `Article ${id}`,
    summary: `Summary ${id}`,
    contentHtml: `<p>Body ${id}</p>`,
    publishedAt,
    fetchedAt: publishedAt,
  };
}

describe('Milestone 3: Syncthing P2P folding, NDJSON compaction, and 90-day pruning', () => {
  beforeEach(() => {
    localStorage.clear();
    useRssStore.getState().reset();
    resetMaintenanceStateForTests();
  });

  it('folds offline edits from mac.ndjson and android.ndjson cleanly without conflicts, even after offline compaction', async () => {
    const mac = new BrowserFallbackAdapter('mac');
    const android = new BrowserFallbackAdapter('android');

    // Device 1 (mac) edits offline: scrolls a1 to 65%, saves a1 at ts=2000, scrolls a1 to 80% at ts=5000
    await appendStateEvent(mac, {
      articleId: 'a1',
      feedId: 'f1',
      readPercentage: 65,
      ts: 1000,
    });
    await appendStateEvent(mac, {
      articleId: 'a1',
      feedId: 'f1',
      isSaved: true,
      ts: 2000,
    });
    await appendStateEvent(mac, {
      articleId: 'a1',
      feedId: 'f1',
      readPercentage: 80,
      ts: 5000,
    });

    // Mac compacts its own log while still offline
    const compactRes = await compactDeviceStateLog(mac, { force: true, now: 6000 });
    expect(compactRes.compacted).toBe(true);
    expect(compactRes.previousLines).toBe(3);
    expect(compactRes.compactedLines).toBe(1);

    // Ensure .tmp file does not remain after atomic rename
    expect(await mac.readTextFile('state/mac.ndjson.tmp')).toBeNull();

    // Device 2 (android) edits offline: scrolls a1 to 30%, unsaves a1 at ts=3000, archives a1 at ts=4000
    await appendStateEvent(android, {
      articleId: 'a1',
      feedId: 'f1',
      readPercentage: 30,
      ts: 2500,
    });
    await appendStateEvent(android, {
      articleId: 'a1',
      feedId: 'f1',
      isSaved: false,
      ts: 3000,
    });
    await appendStateEvent(android, {
      articleId: 'a1',
      feedId: 'f1',
      isArchived: true,
      ts: 4000,
    });

    // On reconnect (both files now synced in state/), folding yields exact cross-device result:
    // - readPercentage: 80 (monotonic max from mac)
    // - isSaved: false (android ts=3000 > mac isSavedTs=2000, not clobbered by mac scroll ts=5000!)
    // - isArchived: true (android ts=4000, not clobbered because mac never emitted isArchived: false)
    const folded = await loadStateFromDisk(mac);
    expect(folded.a1.readPercentage).toBe(80);
    expect(folded.a1.isSaved).toBe(false);
    expect(folded.a1.isArchived).toBe(true);
    expect(folded.a1.isNotInterested).toBe(false);
    expect(folded.a1.updatedAt).toBe(5000);
    expect(await detectSyncConflicts(mac)).toEqual([]);
  });

  it('auto-compacts when device log exceeds 500 lines and uses atomic .tmp -> renameFile', async () => {
    const mac = new BrowserFallbackAdapter('mac');
    const renameSpy = vi.spyOn(mac, 'renameFile');

    const lines: string[] = [];
    for (let i = 1; i <= COMPACT_MAX_LINES; i++) {
      lines.push(
        JSON.stringify({
          articleId: i % 2 === 0 ? 'art-even' : 'art-odd',
          feedId: 'f1',
          readPercentage: Math.min(100, i % 101),
          ts: 1000 + i,
        })
      );
    }
    await mac.writeTextFile('state/mac.ndjson', `${lines.join('\n')}\n`);
    await loadStateFromDisk(mac);

    // Appending the 501st line crosses COMPACT_MAX_LINES and triggers automatic compaction
    await appendStateEvent(mac, {
      articleId: 'art-even',
      feedId: 'f1',
      isSaved: true,
      ts: 9000,
    });

    expect(renameSpy).toHaveBeenCalledWith('state/mac.ndjson.tmp', 'state/mac.ndjson');
    expect(await mac.readTextFile('state/mac.ndjson.tmp')).toBeNull();

    const compactedRaw = await mac.readTextFile('state/mac.ndjson');
    const compactedLines = compactedRaw!.trim().split('\n');
    expect(compactedLines).toHaveLength(2);

    const folded = await loadStateFromDisk(mac);
    expect(folded['art-even']?.readPercentage).toBe(100);
    expect(folded['art-even']?.isSaved).toBe(true);
    expect(folded['art-odd']?.readPercentage).toBe(100);
  });

  it('compacts on the 7-day cadence even below 500 lines and skips before 7 days', async () => {
    const android = new BrowserFallbackAdapter('android');
    const t0 = 1_700_000_000_000;

    await android.writeTextFile(
      'state/android.ndjson',
      [
        JSON.stringify({ articleId: 'a1', feedId: 'f1', readPercentage: 10, ts: t0 }),
        JSON.stringify({ articleId: 'a1', feedId: 'f1', readPercentage: 55, ts: t0 + 1000 }),
      ].join('\n') + '\n'
    );

    // Initial check records baseline timestamp and skips compaction under 500 lines
    const initial = await compactDeviceStateLog(android, { now: t0 + 2000 });
    expect(initial.compacted).toBe(false);
    expect(initial.reason).toBe('skipped');

    // 3 days later: still skipped
    const threeDays = await compactDeviceStateLog(android, {
      now: t0 + 3 * 24 * 60 * 60 * 1000,
    });
    expect(threeDays.compacted).toBe(false);

    // 7 days later: compacts via interval
    const sevenDays = await compactDeviceStateLog(android, {
      now: t0 + 2000 + COMPACT_INTERVAL_MS,
    });
    expect(sevenDays.compacted).toBe(true);
    expect(sevenDays.reason).toBe('interval');
    expect(sevenDays.previousLines).toBe(2);
    expect(sevenDays.compactedLines).toBe(1);
  });

  it('prunes articles older than 90 days on macOS while preserving isSaved: true articles (max once/day)', async () => {
    const mac = new BrowserFallbackAdapter('mac');
    const android = new BrowserFallbackAdapter('android');
    const now = 1_780_000_000_000;
    const oldTs = now - ARTICLE_RETENTION_MS - 5 * 24 * 60 * 60 * 1000; // 95 days old
    const recentTs = now - 10 * 24 * 60 * 60 * 1000; // 10 days old

    const articles = [
      makeArticle('old-unsaved', oldTs),
      makeArticle('old-saved-by-android', oldTs),
      makeArticle('old-manual-saved', oldTs, 'manual'),
      makeArticle('old-manual-unsaved', oldTs, 'manual'),
      makeArticle('recent-unsaved', recentTs),
    ];

    for (const art of articles) {
      await mac.writeTextFile(`articles/${art.id}.json`, JSON.stringify(art));
    }
    useRssStore.getState().setArticles(articles);

    await mac.writeTextFile(
      'state/mac.ndjson',
      [
        JSON.stringify({ articleId: 'old-manual-saved', feedId: 'manual', isSaved: true, ts: oldTs }),
        JSON.stringify({ articleId: 'old-manual-unsaved', feedId: 'manual', isSaved: true, ts: oldTs }),
        JSON.stringify({ articleId: 'old-manual-unsaved', feedId: 'manual', isSaved: false, ts: oldTs + 5000 }),
      ].join('\n') + '\n'
    );
    await mac.writeTextFile(
      'state/android.ndjson',
      JSON.stringify({ articleId: 'old-saved-by-android', feedId: 'f1', isSaved: true, ts: oldTs + 1000 }) + '\n'
    );

    // Android never prunes articles
    const androidPrune = await pruneExpiredArticles(android, { now });
    expect(androidPrune.skippedReason).toBe('not_mac');

    // macOS prunes old unsaved articles (including explicitly unsaved manual URLs) and preserves saved ones
    const macPrune = await pruneExpiredArticles(mac, { now });
    expect(macPrune.prunedCount).toBe(2);
    expect(macPrune.preservedSavedCount).toBe(2);
    expect(macPrune.deletedArticleIds.sort()).toEqual(['old-manual-unsaved', 'old-unsaved']);

    expect(await mac.readTextFile('articles/old-unsaved.json')).toBeNull();
    expect(await mac.readTextFile('articles/old-manual-unsaved.json')).toBeNull();
    expect(await mac.readTextFile('articles/old-saved-by-android.json')).not.toBeNull();
    expect(await mac.readTextFile('articles/old-manual-saved.json')).not.toBeNull();
    expect(await mac.readTextFile('articles/recent-unsaved.json')).not.toBeNull();

    // Store articles also reflect pruned removals
    expect(useRssStore.getState().articles.map((a) => a.id).sort()).toEqual([
      'old-manual-saved',
      'old-saved-by-android',
      'recent-unsaved',
    ]);

    // Running again within 24h is skipped by daily cadence
    const secondRunSameDay = await pruneExpiredArticles(mac, { now: now + 60_000 });
    expect(secondRunSameDay.skippedReason).toBe('interval');

    // Running after 24h executes again
    const nextDayRun = await pruneExpiredArticles(mac, { now: now + PRUNE_INTERVAL_MS + 1000 });
    expect(nextDayRun.skippedReason).toBeUndefined();
  });

  it('initializes .stignore if missing and detects Syncthing sync-conflict files', async () => {
    const mac = new BrowserFallbackAdapter('mac');

    expect(await ensureStignore(mac)).toBe(true);
    expect(await mac.readTextFile('.stignore')).toBe(DEFAULT_STIGNORE_CONTENT);

    // Does not overwrite customized .stignore
    await mac.writeTextFile('.stignore', '*.tmp\ncustom-ignore\n');
    expect(await ensureStignore(mac)).toBe(false);
    expect(await mac.readTextFile('.stignore')).toBe('*.tmp\ncustom-ignore\n');

    await mac.writeTextFile('feeds.sync-conflict-20261205-120000-XYZ.json', '[]');
    await mac.writeTextFile('state/mac.sync-conflict-20261205-120000-XYZ.ndjson', '');

    const summary = await runSyncMaintenance(mac, { now: 1_780_000_000_000 });
    expect(summary.stignoreCreated).toBe(false);
    expect(summary.conflicts).toEqual([
      'feeds.sync-conflict-20261205-120000-XYZ.json',
      'state/mac.sync-conflict-20261205-120000-XYZ.ndjson',
    ]);
  });
});
