import { beforeEach, describe, expect, it } from 'vitest';
import { BrowserFallbackAdapter } from '../platform/browserAdapter';
import { verifyPlatformFileRoundtrip } from '../platform/verifyAdapter';
import { foldStateEvent, useRssStore } from '../store/useRssStore';

describe('Platform roundtrip and Zustand store', () => {
  beforeEach(() => {
    localStorage.clear();
    useRssStore.getState().reset();
  });

  it('passes full read/write/append/list/delete roundtrip on BrowserFallbackAdapter', async () => {
    const adapter = new BrowserFallbackAdapter('mac');
    const result = await verifyPlatformFileRoundtrip(adapter);

    expect(result.ok).toBe(true);
    expect(result.deviceId).toBe('mac');
    expect(result.steps.every((s) => s.passed)).toBe(true);
    expect(await adapter.readTextFile(result.testFilePath)).toBeNull();
  });

  it('folds StateEvents with monotonic max readPercentage and LWW booleans', () => {
    let state = foldStateEvent(undefined, {
      articleId: 'a1',
      feedId: 'f1',
      readPercentage: 64,
      isSaved: true,
      ts: 2000,
    });

    // Older or lower readPercentage does not regress monotonic progress,
    // and older boolean write does not overwrite newer timestamp.
    state = foldStateEvent(state, {
      articleId: 'a1',
      feedId: 'f1',
      readPercentage: 30,
      isSaved: false,
      ts: 1500,
    });
    expect(state.readPercentage).toBe(64);
    expect(state.isSaved).toBe(true);

    // Newer boolean write wins, higher readPercentage wins.
    state = foldStateEvent(state, {
      articleId: 'a1',
      feedId: 'f1',
      readPercentage: 92,
      isSaved: false,
      isArchived: true,
      ts: 3000,
    });
    expect(state.readPercentage).toBe(92);
    expect(state.isSaved).toBe(false);
    expect(state.isArchived).toBe(true);
  });

  it('updates Zustand store state via applyStateEvent', () => {
    useRssStore.getState().setPlatformInfo('android', 'Documents/rss-sync');
    useRssStore.getState().applyStateEvent({
      articleId: 'art-1',
      feedId: 'feed-1',
      readPercentage: 50,
      isSaved: true,
      ts: 1000,
    });

    const store = useRssStore.getState();
    expect(store.deviceId).toBe('android');
    expect(store.syncRoot).toBe('Documents/rss-sync');
    expect(store.articleStates['art-1']?.readPercentage).toBe(50);
    expect(store.articleStates['art-1']?.isSaved).toBe(true);
  });
});
