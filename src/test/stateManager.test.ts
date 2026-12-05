import { beforeEach, describe, expect, it } from 'vitest';
import { BrowserFallbackAdapter } from '../platform/browserAdapter';
import {
  appendStateEvent,
  hydrateStoreFromDisk,
  loadStateFromDisk,
  parseNdjsonLines,
} from '../services/stateManager';
import { useRssStore } from '../store/useRssStore';

describe('stateManager NDJSON loading, folding, and appending', () => {
  beforeEach(() => {
    localStorage.clear();
    useRssStore.getState().reset();
  });

  it('ignores blank lines and malformed trailing partial lines during Syncthing mid-write', () => {
    const raw = [
      '{"articleId":"a1","feedId":"f1","readPercentage":40,"ts":1000}',
      '',
      '   ',
      '{"articleId":"a1","feedId":"f1","isSaved":true,"ts":2000}',
      '{"articleId":"a2","feedId":"f1","readPer', // truncated mid-write
    ].join('\n');

    const events = parseNdjsonLines(raw);
    expect(events).toHaveLength(2);
    expect(events[0].readPercentage).toBe(40);
    expect(events[1].isSaved).toBe(true);
  });

  it('folds events across mac.ndjson and android.ndjson with monotonic progress and LWW booleans', async () => {
    const adapter = new BrowserFallbackAdapter('mac');

    await adapter.writeTextFile(
      'state/mac.ndjson',
      [
        JSON.stringify({ articleId: 'a1', feedId: 'f1', readPercentage: 75, ts: 2000 }),
        JSON.stringify({ articleId: 'a1', feedId: 'f1', isSaved: true, ts: 2000 }),
      ].join('\n') + '\n'
    );

    await adapter.writeTextFile(
      'state/android.ndjson',
      [
        JSON.stringify({ articleId: 'a1', feedId: 'f1', readPercentage: 40, ts: 3000 }),
        JSON.stringify({ articleId: 'a1', feedId: 'f1', isSaved: false, ts: 3500 }),
        JSON.stringify({ articleId: 'a1', feedId: 'f1', isArchived: true, ts: 3600 }),
      ].join('\n') + '\n'
    );

    const folded = await loadStateFromDisk(adapter);
    expect(folded.a1.readPercentage).toBe(75); // monotonic max from mac
    expect(folded.a1.isSaved).toBe(false); // newer ts from android wins
    expect(folded.a1.isArchived).toBe(true);
  });

  it('appends StateEvent to device ndjson and updates Zustand store', async () => {
    const adapter = new BrowserFallbackAdapter('android');

    await appendStateEvent(adapter, {
      articleId: 'art-99',
      feedId: 'feed-1',
      isSaved: true,
      ts: 5000,
    });

    const raw = await adapter.readTextFile('state/android.ndjson');
    expect(raw).toContain('"articleId":"art-99"');
    expect(raw).toContain('"isSaved":true');

    const storeState = useRssStore.getState().articleStates['art-99'];
    expect(storeState?.isSaved).toBe(true);
  });

  it('hydrates feeds, articles, folded state, and clusters into Zustand', async () => {
    const adapter = new BrowserFallbackAdapter('mac');
    await adapter.writeTextFile(
      'feeds.json',
      JSON.stringify([
        {
          id: 'f1',
          url: 'https://example.com/rss.xml',
          title: 'Example Feed',
          lastPolledAt: 1000,
        },
      ])
    );
    await adapter.writeTextFile(
      'articles/a1.json',
      JSON.stringify({
        id: 'a1',
        feedId: 'f1',
        guid: 'g1',
        url: 'https://example.com/post-1',
        title: 'Post 1',
        summary: 'Summary 1',
        contentHtml: '<p>Hello</p>',
        publishedAt: 2000,
        fetchedAt: 2001,
      })
    );
    await adapter.writeTextFile(
      'state/mac.ndjson',
      JSON.stringify({ articleId: 'a1', feedId: 'f1', readPercentage: 55, ts: 2500 }) + '\n'
    );

    await hydrateStoreFromDisk(adapter);

    const store = useRssStore.getState();
    expect(store.isInitialized).toBe(true);
    expect(store.feeds).toHaveLength(1);
    expect(store.articles).toHaveLength(1);
    expect(store.articleStates.a1?.readPercentage).toBe(55);
  });
});
