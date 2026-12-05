import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const pdfjsMocks = vi.hoisted(() => {
  const renderTasks: Array<{ cancel: ReturnType<typeof vi.fn>; promise: Promise<void> }> = [];
  const cleanupSpies: Array<ReturnType<typeof vi.fn>> = [];
  const getDocument = vi.fn();
  const GlobalWorkerOptions = { workerSrc: '' };
  class MockPDFDataRangeTransport {
    length: number;
    initialData: Uint8Array | null;
    progressiveDone: boolean;
    onDataRange = vi.fn();
    requestDataRange = vi.fn();
    abort = vi.fn();
    constructor(length: number, initialData: Uint8Array | null, progressiveDone = false) {
      this.length = length;
      this.initialData = initialData;
      this.progressiveDone = progressiveDone;
    }
  }
  return { renderTasks, cleanupSpies, getDocument, GlobalWorkerOptions, MockPDFDataRangeTransport };
});

vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
  GlobalWorkerOptions: pdfjsMocks.GlobalWorkerOptions,
  getDocument: pdfjsMocks.getDocument,
  PDFDataRangeTransport: pdfjsMocks.MockPDFDataRangeTransport,
}));

vi.mock('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url', () => ({
  default: '/assets/pdf.worker.min.mjs',
}));

import { PdfReaderView } from '../components/PdfReaderView';
import { BrowserFallbackAdapter } from '../platform/browserAdapter';
import { indexPdfFiles, resetPdfIndexCacheForTests } from '../services/pdfIndexer';
import {
  appendStateEvent,
  loadStateFromDisk,
  resetMaintenanceStateForTests,
} from '../services/stateManager';
import { useRssStore } from '../store/useRssStore';
import type { PdfDocument } from '../types/reading';

function createLargeMockPdfDoc(numPages = 100) {
  return {
    numPages,
    destroy: vi.fn().mockResolvedValue(undefined),
    getMetadata: vi.fn().mockResolvedValue({ info: {} }),
    getPage: vi.fn().mockImplementation(async () => {
      const cleanup = vi.fn();
      pdfjsMocks.cleanupSpies.push(cleanup);
      return {
        cleanup,
        getViewport: ({ scale }: { scale: number }) => ({
          width: 600 * scale,
          height: 800 * scale,
        }),
        render: vi.fn().mockImplementation(() => {
          const task = {
            cancel: vi.fn(),
            promise: Promise.resolve(),
          };
          pdfjsMocks.renderTasks.push(task);
          return task;
        }),
      };
    }),
  };
}

describe('Phase 6 Verification Checklist (pdf-reading.md)', () => {
  const originalIntersectionObserver = globalThis.IntersectionObserver;
  const originalGetContext = HTMLCanvasElement.prototype.getContext;

  beforeEach(() => {
    localStorage.clear();
    useRssStore.getState().reset();
    resetMaintenanceStateForTests();
    resetPdfIndexCacheForTests();
    pdfjsMocks.renderTasks.length = 0;
    pdfjsMocks.cleanupSpies.length = 0;
    pdfjsMocks.getDocument.mockReset();

    HTMLCanvasElement.prototype.getContext = vi.fn(
      () => ({}) as CanvasRenderingContext2D
    ) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  });

  afterEach(() => {
    globalThis.IntersectionObserver = originalIntersectionObserver;
    HTMLCanvasElement.prototype.getContext = originalGetContext;
  });

  it('1. Rename Resilience: preserves page 15 progress across Finder rename and Android re-index', async () => {
    const mac = new BrowserFallbackAdapter('mac', true);
    const pdfBytes = new Uint8Array(90_000).fill(7);
    mac.writeBinaryFile('pdfs/ddia.pdf', pdfBytes, 1000);

    const macDocs = await indexPdfFiles(mac);
    expect(macDocs).toHaveLength(1);
    const originalId = macDocs[0].id;

    await appendStateEvent(mac, {
      itemId: originalId,
      itemType: 'pdf',
      feedId: 'pdf',
      readPercentage: 15,
      pdfPosition: { page: 15, yRatio: 0.4, totalPages: 100 },
      ts: 2000,
    });

    // Rename PDF in Finder & sync to Android
    await mac.renameFile('pdfs/ddia.pdf', 'pdfs/designing-data-intensive.pdf');
    resetPdfIndexCacheForTests();
    const androidDocs = await indexPdfFiles(mac);
    expect(androidDocs[0].id).toBe(originalId);
    expect(androidDocs[0].filePath).toBe('pdfs/designing-data-intensive.pdf');

    const folded = await loadStateFromDisk(mac);
    expect(folded[originalId]?.pdfPosition?.page).toBe(15);
  });

  it('2. Jump-Back Conflict Test: page 40 -> 200 -> 42 resolves to 42 (pure LWW, not MAX)', async () => {
    const mac = new BrowserFallbackAdapter('mac', true);
    const android = new BrowserFallbackAdapter('android', false);

    await appendStateEvent(mac, {
      itemId: 'pdf-lww',
      itemType: 'pdf',
      feedId: 'pdf',
      readPercentage: 20,
      pdfPosition: { page: 40, yRatio: 0.1, totalPages: 250 },
      ts: 1000,
    });
    await appendStateEvent(mac, {
      itemId: 'pdf-lww',
      itemType: 'pdf',
      feedId: 'pdf',
      readPercentage: 80,
      pdfPosition: { page: 200, yRatio: 0.2, totalPages: 250 },
      ts: 2000,
    });
    await appendStateEvent(mac, {
      itemId: 'pdf-lww',
      itemType: 'pdf',
      feedId: 'pdf',
      readPercentage: 17,
      pdfPosition: { page: 42, yRatio: 0.5, totalPages: 250 },
      ts: 3000,
    });

    const syncedState = await loadStateFromDisk(android);
    expect(syncedState['pdf-lww']?.pdfPosition?.page).toBe(42);
    expect(syncedState['pdf-lww']?.readPercentage).toBe(17);
  });

  it('3. Large File Memory Test & 5. Offline Launch: virtualizes 100 pages, cleans up off-screen canvases/pages, and loads local worker', async () => {
    let observerCallback: IntersectionObserverCallback | null = null;
    class MockIntersectionObserver {
      constructor(cb: IntersectionObserverCallback) {
        observerCallback = cb;
      }
      observe = vi.fn();
      disconnect = vi.fn();
      unobserve = vi.fn();
      takeRecords = () => [];
      root = null;
      rootMargin = '';
      thresholds = [];
    }
    globalThis.IntersectionObserver =
      MockIntersectionObserver as unknown as typeof IntersectionObserver;

    const mockDoc = createLargeMockPdfDoc(100);
    pdfjsMocks.getDocument.mockReturnValue({
      promise: Promise.resolve(mockDoc),
      destroy: vi.fn().mockResolvedValue(undefined),
    });

    const pdf: PdfDocument = {
      id: 'pdf-large',
      fileName: 'large-book.pdf',
      title: 'large book',
      filePath: 'pdfs/large-book.pdf',
      absoluteUri: 'browser://vfs/pdfs/large-book.pdf',
      fileSize: 80 * 1024 * 1024,
      mtimeMs: 5000,
    };

    render(
      <PdfReaderView
        pdf={pdf}
        isDark={false}
        onToggleTheme={vi.fn()}
        onBack={vi.fn()}
        onToggleSave={vi.fn()}
        onToggleArchive={vi.fn()}
        onToggleNotInterested={vi.fn()}
      />
    );

    await waitFor(() => {
      expect(screen.getByTestId('pdf-page-100')).toBeInTheDocument();
    });

    // Offline Launch: workerSrc points to bundled local asset, never an external URL
    expect(pdfjsMocks.GlobalWorkerOptions.workerSrc).toBe('/assets/pdf.worker.min.mjs');
    expect(pdfjsMocks.GlobalWorkerOptions.workerSrc).not.toMatch(/^https?:\/\//i);

    // Rapidly scroll across 100 pages in sliding window jumps
    for (const target of [1, 25, 50, 75, 98]) {
      act(() => {
        const pageEl = screen.getByTestId(`pdf-page-${target}`);
        const allWrappers = Array.from(document.querySelectorAll('[data-page]'));
        observerCallback?.(
          allWrappers.map((el) => ({
            target: el,
            isIntersecting: el === pageEl,
          })) as unknown as IntersectionObserverEntry[],
          {} as IntersectionObserver
        );
      });

      await waitFor(() => {
        expect(screen.getByTestId(`pdf-canvas-${target}`)).toBeInTheDocument();
      });

      const mountedCanvases = document.querySelectorAll('canvas[data-testid^="pdf-canvas-"]');
      expect(mountedCanvases.length).toBeLessThanOrEqual(3);
    }

    // Off-screen pages had cleanup() and canvas zeroing invoked
    expect(pdfjsMocks.cleanupSpies.some((spy) => spy.mock.calls.length > 0)).toBe(true);
  });

  it('4. Mid-Sync Safety: ignores .syncthing.*.tmp until transfer completes into .pdf', async () => {
    const adapter = new BrowserFallbackAdapter('android', false);

    // Syncthing transfer in progress
    await adapter.writeTextFile('pdfs/.syncthing.bigbook.pdf.tmp', 'partial bytes');
    expect(await indexPdfFiles(adapter)).toEqual([]);

    // Transfer completes
    await adapter.renameFile('pdfs/.syncthing.bigbook.pdf.tmp', 'pdfs/bigbook.pdf');
    const docs = await indexPdfFiles(adapter);
    expect(docs).toHaveLength(1);
    expect(docs[0].fileName).toBe('bigbook.pdf');
  });
});
