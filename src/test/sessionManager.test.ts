import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BrowserFallbackAdapter } from '../platform/browserAdapter';
import { deleteAllArticlesAndFiles } from '../services/fetcher';
import {
  SESSION_COMPACT_MAX_LINES,
  appendSessionEvent,
  compactDeviceSessionLog,
  getSessionLogDiagnostics,
  loadSessionsFromDisk,
  parseSessionNdjsonLines,
  resetSessionManagerStateForTests,
} from '../services/sessionManager';
import {
  DEFAULT_STIGNORE_CONTENT,
  detectSyncConflicts,
  resetMaintenanceStateForTests,
} from '../services/stateManager';
import { useRssStore } from '../store/useRssStore';
import type { ReadingSessionEvent } from '../types/rss';

function makeSession(overrides: Partial<ReadingSessionEvent> = {}): ReadingSessionEvent {
  return {
    id: overrides.id ?? '00000001abcdef01',
    ts: overrides.ts ?? 1_780_000_000_000,
    date: overrides.date ?? '2026-12-06',
    deviceId: overrides.deviceId ?? 'mac',
    itemId: overrides.itemId ?? 'art-1',
    itemType: overrides.itemType ?? 'article',
    title: overrides.title ?? 'Sample Article',
    sourceName: overrides.sourceName ?? 'Engineering Blog',
    durationSec: overrides.durationSec ?? 45,
    startPct: overrides.startPct ?? 10,
    endPct: overrides.endPct ?? 55,
  };
}

describe('sessionManager (conflict-free NDJSON reading session log)', () => {
  beforeEach(() => {
    localStorage.clear();
    useRssStore.getState().reset();
    resetMaintenanceStateForTests();
    resetSessionManagerStateForTests();
    vi.restoreAllMocks();
  });

  it('ignores sessions under 5 seconds and persists valid sessions to store and disk', async () => {
    const mac = new BrowserFallbackAdapter('mac', true);

    await appendSessionEvent(mac, makeSession({ id: 'too-short-000001', durationSec: 4 }));
    expect(useRssStore.getState().sessions).toHaveLength(0);
    expect(await mac.readTextFile('sessions/mac.ndjson')).toBeNull();

    await appendSessionEvent(mac, makeSession({ id: 'valid-slice-0001', durationSec: 5 }));
    expect(useRssStore.getState().sessions).toHaveLength(1);
    const raw = await mac.readTextFile('sessions/mac.ndjson');
    expect(raw).toContain('valid-slice-0001');
  });

  it('deduplicates by event id, merges mac.ndjson + android.ndjson, and ignores malformed/partial trailing lines', async () => {
    const mac = new BrowserFallbackAdapter('mac', true);

    const e1 = makeSession({
      id: 'mac-slice-000001',
      deviceId: 'mac',
      durationSec: 60,
      ts: 1000,
    });
    const e2 = makeSession({
      id: 'android-slice-01',
      deviceId: 'android',
      durationSec: 30,
      ts: 2000,
      startPct: 55,
      endPct: 92,
    });

    await mac.writeTextFile(
      'sessions/mac.ndjson',
      `${JSON.stringify(e1)}\n${JSON.stringify(e1)}\n{"id":"partial-mid-write\n`
    );
    await mac.writeTextFile('sessions/android.ndjson', `${JSON.stringify(e2)}\n\n`);

    const loaded = await loadSessionsFromDisk(mac);
    expect(loaded).toHaveLength(2);
    expect(loaded.map((s) => s.id)).toEqual(['mac-slice-000001', 'android-slice-01']);
    expect(loaded.reduce((sum, s) => sum + s.durationSec, 0)).toBe(90);

    expect(parseSessionNdjsonLines('{"bad":true}\nnot-json').length).toBe(0);
  });

  it('compacts local device session log by (date, itemId) using atomic .tmp -> renameFile when exceeding 1000 lines', async () => {
    const mac = new BrowserFallbackAdapter('mac', true);
    const renameSpy = vi.spyOn(mac, 'renameFile');

    const lines: string[] = [];
    for (let i = 0; i < SESSION_COMPACT_MAX_LINES; i++) {
      lines.push(
        JSON.stringify(
          makeSession({
            id: `slice-${String(i).padStart(8, '0')}`,
            ts: 1000 + i,
            date: i % 2 === 0 ? '2026-12-05' : '2026-12-06',
            itemId: i % 2 === 0 ? 'art-even' : 'art-odd',
            title: i === SESSION_COMPACT_MAX_LINES - 1 ? 'Updated Odd Title' : 'Old Title',
            durationSec: 10,
            startPct: i === 0 || i === 1 ? 5 : 20,
            endPct: i >= SESSION_COMPACT_MAX_LINES - 2 ? 95 : 50,
          })
        )
      );
    }

    await mac.writeTextFile('sessions/mac.ndjson', `${lines.join('\n')}\n`);
    await loadSessionsFromDisk(mac);

    // 1001st event triggers automatic compaction
    await appendSessionEvent(
      mac,
      makeSession({
        id: 'slice-trigger-001',
        ts: 999_999,
        date: '2026-12-06',
        itemId: 'art-odd',
        title: 'Final Odd Title',
        durationSec: 25,
        startPct: 95,
        endPct: 100,
      })
    );

    expect(renameSpy).toHaveBeenCalledWith('sessions/mac.ndjson.tmp', 'sessions/mac.ndjson');
    expect(await mac.readTextFile('sessions/mac.ndjson.tmp')).toBeNull();

    const diag = await getSessionLogDiagnostics(mac);
    expect(diag.logPath).toBe('sessions/mac.ndjson');
    expect(diag.lineCount).toBe(2);

    const compacted = await loadSessionsFromDisk(mac);
    const even = compacted.find((e) => e.itemId === 'art-even')!;
    const odd = compacted.find((e) => e.itemId === 'art-odd')!;

    expect(even.durationSec).toBe(500 * 10);
    expect(even.startPct).toBe(5);
    expect(even.endPct).toBe(95);

    expect(odd.durationSec).toBe(500 * 10 + 25);
    expect(odd.startPct).toBe(5);
    expect(odd.endPct).toBe(100);
    expect(odd.title).toBe('Final Odd Title');

    // Manual force compaction works on small logs too
    await appendSessionEvent(
      mac,
      makeSession({
        id: 'slice-manual-0001',
        ts: 1_000_500,
        date: '2026-12-06',
        itemId: 'art-odd',
        durationSec: 15,
        startPct: 100,
        endPct: 100,
      })
    );
    const manualRes = await compactDeviceSessionLog(mac, { force: true });
    expect(manualRes.compacted).toBe(true);
    expect(manualRes.reason).toBe('forced');
    expect(manualRes.compactedLines).toBe(2);
  });

  it('includes sessions/*.tmp in .stignore, scans sessions/ for sync conflicts, and preserves sessions by default on deleteAllArticlesAndFiles', async () => {
    const mac = new BrowserFallbackAdapter('mac', true);
    expect(DEFAULT_STIGNORE_CONTENT).toContain('sessions/*.tmp');

    await appendSessionEvent(mac, makeSession({ id: 'keep-session-0001', durationSec: 40 }));
    await mac.writeTextFile('sessions/mac.sync-conflict-20261206-ABC.ndjson', '');

    const conflicts = await detectSyncConflicts(mac);
    expect(conflicts).toEqual(['sessions/mac.sync-conflict-20261206-ABC.ndjson']);

    // Default deleteAllArticlesAndFiles preserves sessions/*.ndjson
    await deleteAllArticlesAndFiles(mac);
    expect(await mac.readTextFile('sessions/mac.ndjson')).not.toBeNull();
    expect(useRssStore.getState().sessions).toHaveLength(1);

    // Explicit opt-in includeSessions removes sessions/*.ndjson
    await deleteAllArticlesAndFiles(mac, { includeSessions: true });
    expect(await mac.readTextFile('sessions/mac.ndjson')).toBeNull();
    expect(useRssStore.getState().sessions).toHaveLength(0);
  });
});
