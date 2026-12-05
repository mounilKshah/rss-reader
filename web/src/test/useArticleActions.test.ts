import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RssDatabase } from '../db/schema';
import { useArticleActions } from '../hooks/useArticleActions';

describe('useArticleActions', () => {
  let testDb: RssDatabase;

  beforeEach(() => {
    testDb = new RssDatabase(`TestActionsDb_${Math.random().toString(36).slice(2)}`);
  });

  afterEach(async () => {
    await testDb.delete();
  });

  it('creates and toggles isSaved, isArchived, isNotInterested without clobbering readPercentage', async () => {
    await testDb.articleStates.put({
      articleId: 'art-1',
      feedId: 'feed-1',
      readPercentage: 65,
      isSaved: false,
      isArchived: false,
      isNotInterested: false,
      updatedAt: 1000,
      syncPending: 0,
    });

    const { result } = renderHook(() => useArticleActions(testDb));

    await act(async () => {
      await result.current.toggleSave({ id: 'art-1', feedId: 'feed-1' });
    });

    let state = await testDb.articleStates.get('art-1');
    expect(state?.isSaved).toBe(true);
    expect(state?.readPercentage).toBe(65);
    expect(state?.syncPending).toBe(1);

    await act(async () => {
      await result.current.toggleArchive({ id: 'art-1', feedId: 'feed-1' });
    });

    state = await testDb.articleStates.get('art-1');
    expect(state?.isSaved).toBe(true);
    expect(state?.isArchived).toBe(true);

    await act(async () => {
      await result.current.toggleNotInterested({ id: 'art-1', feedId: 'feed-1' });
    });

    state = await testDb.articleStates.get('art-1');
    expect(state?.isNotInterested).toBe(true);
  });

  it('inserts default state on first action when no row exists', async () => {
    const { result } = renderHook(() => useArticleActions(testDb));

    await act(async () => {
      await result.current.toggleSave({ id: 'new-art', feedId: 'feed-2' });
    });

    const state = await testDb.articleStates.get('new-art');
    expect(state).toMatchObject({
      articleId: 'new-art',
      feedId: 'feed-2',
      readPercentage: 0,
      isSaved: true,
      isArchived: false,
      isNotInterested: false,
      syncPending: 1,
    });
  });
});
