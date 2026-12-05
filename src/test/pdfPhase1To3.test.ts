import { beforeEach, describe, expect, it, vi } from 'vitest';
import { isValidPdfFile } from '../platform/adapter';
import { BrowserFallbackAdapter } from '../platform/browserAdapter';
import {
  PDF_INDEX_CACHE_KEY,
  derivePdfTitle,
  indexPdfFiles,
  resetPdfIndexCacheForTests,
} from '../services/pdfIndexer';
import {
  appendStateEvent,
  compactDeviceStateLog,
  detectSyncConflicts,
  hydrateStoreFromDisk,
  loadStateFromDisk,
  parseNdjsonLines,
  reloadStateAndMetadataFromDisk,
  resetMaintenanceStateForTests,
} from '../services/stateManager';
import { foldStateEvent, useRssStore } from '../store/useRssStore';
import { computePartialSha256FromBuffer, computePartialSha256FromChunks } from '../utils/hash';

describe('PDF Reading Plan Phases 1-3', () => {
  beforeEach(() => {
    localStorage.clear();
    useRssStore.getState().reset();
    resetMaintenanceStateForTests();
    resetPdfIndexCacheForTests();
  });

  describe('Phase 1: Backward-compatible state & split conflict resolution', () => {
    it('parses legacy articleId lines and new pdf lines seamlessly without migration', () => {
      const raw = [
        JSON.stringify({ articleId: 'art-1', feedId: 'f1', readPercentage: 55, ts: 1000 }),
        JSON.stringify({
          itemId: 'pdf-1',
          itemType: 'pdf',
          feedId: 'pdf',
          readPercentage: 25,
          pdfPosition: { page: 50, yRatio: 0.4, totalPages: 200 },
          ts: 2000,
        }),
        '{"itemId":"broken', // mid-write partial line
      ].join('\n');

      const events = parseNdjsonLines(raw);
      expect(events).toHaveLength(2);
      expect(events[0].itemId).toBe('art-1');
      expect(events[0].itemType).toBe('article');
      expect(events[1].itemId).toBe('pdf-1');
      expect(events[1].itemType).toBe('pdf');
      expect(events[1].pdfPosition).toEqual({ page: 50, yRatio: 0.4, totalPages: 200 });
    });

    it('keeps MAX(readPercentage) for articles and uses pure LWW for pdfs (jump-back test)', async () => {
      const mac = new BrowserFallbackAdapter('mac');
      const android = new BrowserFallbackAdapter('android');

      // Article: MAX(readPercentage)
      let articleState = foldStateEvent(undefined, {
        articleId: 'art-1',
        feedId: 'f1',
        readPercentage: 80,
        ts: 1000,
      });
      articleState = foldStateEvent(articleState, {
        articleId: 'art-1',
        feedId: 'f1',
        readPercentage: 20,
        ts: 2000,
      });
      expect(articleState.readPercentage).toBe(80);

      // PDF Jump-Back Conflict Test:
      // Mac reads p.40 (ts=1000) -> jumps to p.200 (ts=2000) -> jumps back to p.42 (ts=3000)
      // Then saves at ts=5000 (without pdfPosition/readPercentage) and compacts mac.ndjson.
      await appendStateEvent(mac, {
        itemId: 'pdf-abc',
        itemType: 'pdf',
        feedId: 'pdf',
        readPercentage: 20,
        pdfPosition: { page: 40, yRatio: 0.1, totalPages: 200 },
        ts: 1000,
      });
      await appendStateEvent(mac, {
        itemId: 'pdf-abc',
        itemType: 'pdf',
        feedId: 'pdf',
        readPercentage: 99,
        pdfPosition: { page: 200, yRatio: 0.5, totalPages: 200 },
        ts: 2000,
      });
      await appendStateEvent(mac, {
        itemId: 'pdf-abc',
        itemType: 'pdf',
        feedId: 'pdf',
        readPercentage: 21,
        pdfPosition: { page: 42, yRatio: 0.25, totalPages: 200 },
        ts: 3000,
      });
      await appendStateEvent(mac, {
        itemId: 'pdf-abc',
        itemType: 'pdf',
        isSaved: true,
        ts: 5000,
      });

      const compactRes = await compactDeviceStateLog(mac, { force: true, now: 6000 });
      expect(compactRes.compacted).toBe(true);
      expect(compactRes.compactedLines).toBe(1);

      // Android had an older read at ts=2500 (p.100) and un-saves at ts=6000
      await appendStateEvent(android, {
        itemId: 'pdf-abc',
        itemType: 'pdf',
        feedId: 'pdf',
        readPercentage: 50,
        pdfPosition: { page: 100, yRatio: 0.0, totalPages: 200 },
        ts: 2500,
      });
      await appendStateEvent(android, {
        itemId: 'pdf-abc',
        itemType: 'pdf',
        isSaved: false,
        ts: 6000,
      });

      const folded = await loadStateFromDisk(android);
      expect(folded['pdf-abc'].itemType).toBe('pdf');
      expect(folded['pdf-abc'].readPercentage).toBe(21);
      expect(folded['pdf-abc'].pdfPosition).toEqual({
        page: 42,
        yRatio: 0.25,
        totalPages: 200,
      });
      expect(folded['pdf-abc'].isSaved).toBe(false);
    });
  });

  describe('Phase 2: PDF filtering and partial SHA-256 fingerprinting', () => {
    it('strictly filters out Syncthing artifacts, non-PDFs, and 0-byte files', () => {
      expect(isValidPdfFile('book.pdf', 1024)).toBe(true);
      expect(isValidPdfFile('BOOK.PDF', 1024)).toBe(true);
      expect(isValidPdfFile('.syncthing.book.pdf.tmp', 1024)).toBe(false);
      expect(isValidPdfFile('book.sync-conflict-20261205-120000-ABCDEF.pdf', 1024)).toBe(false);
      expect(isValidPdfFile('.stfolder', 10)).toBe(false);
      expect(isValidPdfFile('.stignore', 10)).toBe(false);
      expect(isValidPdfFile('notes.txt', 1024)).toBe(false);
      expect(isValidPdfFile('empty.pdf', 0)).toBe(false);
    });

    it('computes identical partial SHA-256 across whole buffer and 64KB head/tail chunks', async () => {
      const small = new TextEncoder().encode('%PDF-1.4 small sample content');
      const smallHash = await computePartialSha256FromBuffer(small);
      expect(smallHash).toMatch(/^[0-9a-f]{16}$/);
      expect(await computePartialSha256FromChunks(small, null, small.byteLength)).toBe(smallHash);

      // > 64KB file where middle bytes differ: partial SHA-256 must match when head+tail+size match
      const size = 150_000;
      const bufA = new Uint8Array(size).fill(1);
      const bufB = new Uint8Array(size).fill(1);
      bufA[70_000] = 99;
      bufB[70_000] = 42;
      expect(await computePartialSha256FromBuffer(bufA)).toBe(
        await computePartialSha256FromBuffer(bufB)
      );

      // Tail byte change alters the partial SHA-256
      bufB[size - 10] = 77;
      expect(await computePartialSha256FromBuffer(bufA)).not.toBe(
        await computePartialSha256FromBuffer(bufB)
      );
    });

    it('detects sync conflicts inside pdfs/ directory as well as state/ and articles/', async () => {
      const adapter = new BrowserFallbackAdapter('mac');
      await adapter.writeTextFile('pdfs/ddia.sync-conflict-20261205-ABC.pdf', 'pdf');
      expect(await detectSyncConflicts(adapter)).toEqual([
        'pdfs/ddia.sync-conflict-20261205-ABC.pdf',
      ]);
    });
  });

  describe('Phase 3: Local PDF indexer, cache hits, rename resilience, and hydration', () => {
    it('derives clean fallback titles from filenames', () => {
      expect(derivePdfTitle('designing-data_intensive.pdf')).toBe('designing data intensive');
      expect(derivePdfTitle('Attention_Is_All_You_Need.PDF')).toBe('Attention Is All You Need');
    });

    it('caches partial SHA-256 in localStorage and skips re-hashing on cache hits', async () => {
      const adapter = new BrowserFallbackAdapter('mac');
      adapter.writeBinaryFile('pdfs/ddia_ch1.pdf', new TextEncoder().encode('%PDF-1.4 ddia'), 1000);
      await adapter.writeTextFile('pdfs/.syncthing.ddia_ch1.pdf.tmp', 'partial');
      await adapter.writeTextFile('pdfs/readme.txt', 'ignore me');

      const hashSpy = vi.spyOn(adapter, 'computePartialSha256');

      const first = await indexPdfFiles(adapter);
      expect(first).toHaveLength(1);
      expect(first[0].title).toBe('ddia ch1');
      expect(first[0].filePath).toBe('pdfs/ddia_ch1.pdf');
      expect(hashSpy).toHaveBeenCalledTimes(1);
      expect(useRssStore.getState().pdfs).toEqual(first);
      expect(localStorage.getItem(PDF_INDEX_CACHE_KEY)).toContain(first[0].id);

      // Second launch with unchanged file metadata hits cache without calling computePartialSha256
      const second = await indexPdfFiles(adapter);
      expect(second).toEqual(first);
      expect(hashSpy).toHaveBeenCalledTimes(1);

      // Rename resilience: renaming file preserves identical partial SHA-256 ID and ReadingState link
      await appendStateEvent(adapter, {
        itemId: first[0].id,
        itemType: 'pdf',
        readPercentage: 30,
        pdfPosition: { page: 15, yRatio: 0.2, totalPages: 50 },
        ts: 2000,
      });
      await adapter.renameFile('pdfs/ddia_ch1.pdf', 'pdfs/ddia-renamed.pdf');

      const afterRename = await indexPdfFiles(adapter);
      expect(afterRename).toHaveLength(1);
      expect(afterRename[0].id).toBe(first[0].id);
      expect(afterRename[0].title).toBe('ddia renamed');
      expect(hashSpy).toHaveBeenCalledTimes(2);
    });

    it('hydrates and reloads pdfs alongside articles into Zustand store', async () => {
      const adapter = new BrowserFallbackAdapter('mac');
      adapter.writeBinaryFile('pdfs/systems-paper.pdf', new TextEncoder().encode('%PDF-1.4 sys'), 5000);

      await hydrateStoreFromDisk(adapter);
      expect(useRssStore.getState().pdfs).toHaveLength(1);
      expect(useRssStore.getState().pdfs[0].title).toBe('systems paper');

      adapter.writeBinaryFile('pdfs/another_doc.pdf', new TextEncoder().encode('%PDF-1.4 two'), 6000);
      await reloadStateAndMetadataFromDisk(adapter);
      expect(useRssStore.getState().pdfs).toHaveLength(2);
      expect(useRssStore.getState().pdfs[0].fileName).toBe('another_doc.pdf');
    });
  });
});
