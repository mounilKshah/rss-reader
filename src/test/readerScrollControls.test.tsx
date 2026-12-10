import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const pdfjsMocks = vi.hoisted(() => {
  const getDocument = vi.fn();
  const GlobalWorkerOptions = { workerSrc: '' };
  class MockPDFDataRangeTransport {
    onDataRange = vi.fn();
    requestDataRange = vi.fn();
    abort = vi.fn();
  }
  return { getDocument, GlobalWorkerOptions, MockPDFDataRangeTransport };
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
import { ReaderView } from '../components/ReaderView';
import { getPlatformAdapter, resetPlatformAdapterForTests } from '../platform';
import type { BrowserFallbackAdapter } from '../platform/browserAdapter';
import { useRssStore } from '../store/useRssStore';
import type { PdfDocument } from '../types/reading';
import type { Article } from '../types/rss';

function makeArticle(id = 'art-checkpoint'): Article {
  return {
    id,
    feedId: 'feed-1',
    guid: id,
    url: `https://example.com/${id}`,
    title: 'Longform Systems Essay',
    summary: 'Summary text',
    contentHtml: `<p>${'Detailed paragraph content. '.repeat(20)}</p>`,
    publishedAt: 1_700_000_000_000,
    fetchedAt: 1_700_000_000_000,
  };
}

function createMockPdfDoc(numPages = 8) {
  return {
    numPages,
    destroy: vi.fn().mockResolvedValue(undefined),
    getMetadata: vi.fn().mockResolvedValue({ info: {} }),
    getPage: vi.fn().mockImplementation(async () => ({
      cleanup: vi.fn(),
      getViewport: ({ scale }: { scale: number }) => ({
        width: 600 * scale,
        height: 800 * scale,
      }),
      render: vi.fn().mockReturnValue({
        cancel: vi.fn(),
        promise: Promise.resolve(),
      }),
    })),
  };
}

function installDynamicPageGeometry(container: HTMLElement): HTMLElement[] {
  const wrappers = Array.from(container.querySelectorAll<HTMLElement>('[data-page]'));
  for (const el of wrappers) {
    Object.defineProperty(el, 'offsetHeight', {
      configurable: true,
      get() {
        return parseInt(this.style.height || '800', 10);
      },
    });
    Object.defineProperty(el, 'offsetTop', {
      configurable: true,
      get() {
        const pageNum = Number(this.dataset.page || '1');
        let top = 24;
        for (let i = 1; i < pageNum; i++) {
          const prev = container.querySelector<HTMLElement>(`[data-page="${i}"]`);
          top += (prev ? parseInt(prev.style.height || '800', 10) : 800) + 16;
        }
        return top;
      },
    });
  }
  return wrappers;
}

describe('Reader checkpoint and back-to-top controls', () => {
  const originalScrollTo = window.scrollTo;
  const originalScrollY = Object.getOwnPropertyDescriptor(window, 'scrollY');
  const originalInnerHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight');
  const originalGetContext = HTMLCanvasElement.prototype.getContext;
  const originalIntersectionObserver = globalThis.IntersectionObserver;
  const originalResizeObserver = globalThis.ResizeObserver;

  beforeEach(() => {
    localStorage.clear();
    useRssStore.getState().reset();
    resetPlatformAdapterForTests();
    pdfjsMocks.getDocument.mockReset();

    Object.defineProperty(window, 'scrollY', { configurable: true, writable: true, value: 0 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 400 });
    HTMLCanvasElement.prototype.getContext = vi.fn(
      () => ({}) as CanvasRenderingContext2D
    ) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  });

  afterEach(() => {
    window.scrollTo = originalScrollTo;
    if (originalScrollY) {
      Object.defineProperty(window, 'scrollY', originalScrollY);
    }
    if (originalInnerHeight) {
      Object.defineProperty(window, 'innerHeight', originalInnerHeight);
    }
    HTMLCanvasElement.prototype.getContext = originalGetContext;
    globalThis.IntersectionObserver = originalIntersectionObserver;
    globalThis.ResizeObserver = originalResizeObserver;
  });

  it('opens ReaderView at top with a checkpoint button, jumps on click, and provides Back to top when scrolled', async () => {
    const scrollToSpy = vi.fn();
    window.scrollTo = scrollToSpy;

    const article = makeArticle('art-1');
    useRssStore.getState().applyStateEvent({
      articleId: article.id,
      feedId: article.feedId,
      readPercentage: 45,
      ts: 1000,
    });

    render(
      <ReaderView
        article={article}
        feedTitle="Systems Blog"
        isDark={false}
        onToggleTheme={vi.fn()}
        onBack={vi.fn()}
        onToggleSave={vi.fn()}
        onToggleArchive={vi.fn()}
        onToggleNotInterested={vi.fn()}
      />
    );

    // Opens at top instead of auto-scrolling to 45%
    expect(scrollToSpy).toHaveBeenCalledTimes(1);
    expect(scrollToSpy).toHaveBeenCalledWith({ top: 0, behavior: 'instant' });
    expect(screen.queryByRole('button', { name: 'Back to top' })).not.toBeInTheDocument();

    const content = screen.getByTestId('reader-content');
    Object.defineProperty(content, 'scrollHeight', { configurable: true, value: 2000 });

    const checkpointBtn = screen.getByRole('button', { name: 'Previous checkpoint (45%)' });
    fireEvent.click(checkpointBtn);

    // Checkpoint button hides after clicking and viewport scrolls to (45% * 2000 - 400) = 500
    expect(screen.queryByRole('button', { name: 'Previous checkpoint (45%)' })).not.toBeInTheDocument();
    await waitFor(() => {
      expect(scrollToSpy).toHaveBeenCalledWith({ top: 500, behavior: 'instant' });
    });

    // Scrolling down reveals "Back to top"
    act(() => {
      Object.defineProperty(window, 'scrollY', { configurable: true, writable: true, value: 500 });
      window.dispatchEvent(new Event('scroll'));
    });

    const backToTopBtn = screen.getByRole('button', { name: 'Back to top' });
    fireEvent.click(backToTopBtn);
    expect(scrollToSpy).toHaveBeenLastCalledWith({ top: 0, behavior: 'smooth' });

    act(() => {
      Object.defineProperty(window, 'scrollY', { configurable: true, writable: true, value: 0 });
      window.dispatchEvent(new Event('scroll'));
    });
    expect(screen.queryByRole('button', { name: 'Back to top' })).not.toBeInTheDocument();
  });

  it('allows dismissing the ReaderView checkpoint button and hides it at 0% or 100%', () => {
    const articleZero = makeArticle('art-zero');
    const { rerender } = render(
      <ReaderView
        article={articleZero}
        isDark={false}
        onToggleTheme={vi.fn()}
        onBack={vi.fn()}
        onToggleSave={vi.fn()}
        onToggleArchive={vi.fn()}
        onToggleNotInterested={vi.fn()}
      />
    );
    expect(screen.queryByRole('button', { name: /Previous checkpoint/i })).not.toBeInTheDocument();

    const articleFull = makeArticle('art-full');
    useRssStore.getState().applyStateEvent({
      articleId: articleFull.id,
      feedId: articleFull.feedId,
      readPercentage: 100,
      ts: 1000,
    });
    rerender(
      <ReaderView
        article={articleFull}
        isDark={false}
        onToggleTheme={vi.fn()}
        onBack={vi.fn()}
        onToggleSave={vi.fn()}
        onToggleArchive={vi.fn()}
        onToggleNotInterested={vi.fn()}
      />
    );
    expect(screen.queryByRole('button', { name: /Previous checkpoint/i })).not.toBeInTheDocument();

    const articlePartial = makeArticle('art-partial');
    useRssStore.getState().applyStateEvent({
      articleId: articlePartial.id,
      feedId: articlePartial.feedId,
      readPercentage: 30,
      ts: 2000,
    });
    rerender(
      <ReaderView
        article={articlePartial}
        isDark={false}
        onToggleTheme={vi.fn()}
        onBack={vi.fn()}
        onToggleSave={vi.fn()}
        onToggleArchive={vi.fn()}
        onToggleNotInterested={vi.fn()}
      />
    );

    expect(screen.getByRole('button', { name: 'Previous checkpoint (30%)' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss checkpoint' }));
    expect(screen.queryByRole('button', { name: 'Previous checkpoint (30%)' })).not.toBeInTheDocument();
  });

  it('opens PdfReaderView at page 1 with a checkpoint button, preserves checkpoint on Back without scrolling, and supports Back to top', async () => {
    class MockIntersectionObserver {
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

    pdfjsMocks.getDocument.mockReturnValue({
      promise: Promise.resolve(createMockPdfDoc(8)),
      destroy: vi.fn().mockResolvedValue(undefined),
    });

    const pdf: PdfDocument = {
      id: 'pdf-checkpoint',
      fileName: 'book.pdf',
      title: 'Systems Book',
      filePath: 'pdfs/book.pdf',
      absoluteUri: 'browser://vfs/pdfs/book.pdf',
      fileSize: 1024 * 100,
      mtimeMs: 5000,
    };

    useRssStore.getState().applyStateEvent({
      itemId: pdf.id,
      itemType: 'pdf',
      feedId: 'pdf',
      readPercentage: 38,
      pdfPosition: { page: 4, yRatio: 0.5, totalPages: 8 },
      ts: 1000,
    });

    const onBack = vi.fn();
    const { unmount } = render(
      <PdfReaderView
        pdf={pdf}
        isDark={false}
        onToggleTheme={vi.fn()}
        onBack={onBack}
        onToggleSave={vi.fn()}
        onToggleArchive={vi.fn()}
        onToggleNotInterested={vi.fn()}
      />
    );

    await waitFor(() => {
      expect(screen.getByTestId('pdf-page-8')).toBeInTheDocument();
    });

    const container = screen.getByTestId('pdf-scroll-container');
    const pageInput = screen.getByLabelText('Jump to page') as HTMLInputElement;

    // Starts at page 1 and top instead of auto-scrolling to page 4
    expect(pageInput.value).toBe('1');
    expect(container.scrollTop).toBe(0);
    expect(screen.queryByRole('button', { name: 'Back to top' })).not.toBeInTheDocument();

    const checkpointBtn = screen.getByRole('button', {
      name: 'Previous checkpoint (p. 4 · 38%)',
    });

    // Clicking Back without scrolling preserves the saved page 4 checkpoint
    fireEvent.click(screen.getByRole('button', { name: /Back/ }));
    await waitFor(() => {
      expect(onBack).toHaveBeenCalledTimes(1);
    });
    expect(useRssStore.getState().articleStates[pdf.id]?.pdfPosition).toEqual({
      page: 4,
      yRatio: 0.5,
      totalPages: 8,
    });

    // Mock page 4 geometry and click the checkpoint button
    const page4 = screen.getByTestId('pdf-page-4');
    Object.defineProperty(page4, 'offsetTop', { configurable: true, value: 3000 });
    Object.defineProperty(page4, 'offsetHeight', { configurable: true, value: 1000 });

    fireEvent.click(checkpointBtn);

    expect(pageInput.value).toBe('4');
    expect(container.scrollTop).toBe(3500);
    expect(
      screen.queryByRole('button', { name: 'Previous checkpoint (p. 4 · 38%)' })
    ).not.toBeInTheDocument();

    // Back to top button appears and jumps back to page 1 / scrollTop = 0
    const backToTopBtn = screen.getByRole('button', { name: 'Back to top' });
    fireEvent.click(backToTopBtn);

    expect(pageInput.value).toBe('1');
    expect(container.scrollTop).toBe(0);
    expect(screen.queryByRole('button', { name: 'Back to top' })).not.toBeInTheDocument();

    unmount();
  });

  it('maintains the current PDF page and offset when rotating the phone or changing zoom', async () => {
    class MockIntersectionObserver {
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

    const resizeCallbacks: ResizeObserverCallback[] = [];
    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallbacks.push(cb);
      }
      observe = vi.fn();
      disconnect = vi.fn();
      unobserve = vi.fn();
    }
    globalThis.ResizeObserver =
      MockResizeObserver as unknown as typeof ResizeObserver;

    pdfjsMocks.getDocument.mockReturnValue({
      promise: Promise.resolve(createMockPdfDoc(8)),
      destroy: vi.fn().mockResolvedValue(undefined),
    });

    const pdf: PdfDocument = {
      id: 'pdf-rotate',
      fileName: 'book.pdf',
      title: 'Rotation Book',
      filePath: 'pdfs/book.pdf',
      absoluteUri: 'browser://vfs/pdfs/book.pdf',
      fileSize: 1024 * 100,
      mtimeMs: 5000,
    };

    const { unmount } = render(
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
      expect(screen.getByTestId('pdf-page-8')).toBeInTheDocument();
    });

    const container = screen.getByTestId('pdf-scroll-container');
    const pageInput = screen.getByLabelText('Jump to page') as HTMLInputElement;

    const wrappers = installDynamicPageGeometry(container);

    // Start in portrait (390px)
    let currentWidth = 390;
    Object.defineProperty(container, 'clientWidth', {
      configurable: true,
      get: () => currentWidth,
    });
    act(() => {
      resizeCallbacks.forEach((cb) => cb([], {} as ResizeObserver));
    });

    // Scroll to page 5 at yRatio = 0.5
    const portraitPage5 = screen.getByTestId('pdf-page-5');
    const portraitPage5Top = portraitPage5.offsetTop;
    const portraitPage5Height = portraitPage5.offsetHeight;

    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue({
      top: 0,
      bottom: 700,
      left: 0,
      right: 390,
      width: 390,
      height: 700,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    wrappers.forEach((el, idx) => {
      const p = idx + 1;
      const h = portraitPage5Height;
      const top = (p - 5) * (h + 16) - h * 0.5;
      vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
        top,
        bottom: top + h,
        left: 0,
        right: 390,
        width: 390,
        height: h,
        x: 0,
        y: top,
        toJSON: () => ({}),
      });
    });

    container.scrollTop = portraitPage5Top + 0.5 * portraitPage5Height;
    act(() => {
      fireEvent.scroll(container);
    });
    expect(pageInput.value).toBe('5');

    // Rotate to landscape (840px): simulate a spurious clamped scroll event before ResizeObserver runs
    currentWidth = 840;
    wrappers.forEach((el, idx) => {
      const p = idx + 1;
      const h = portraitPage5Height;
      const top = (p - 2) * (h + 16); // would look like page 2 if not guarded!
      vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
        top,
        bottom: top + h,
        left: 0,
        right: 840,
        width: 840,
        height: h,
        x: 0,
        y: top,
        toJSON: () => ({}),
      });
    });
    act(() => {
      fireEvent.scroll(container);
    });
    expect(pageInput.value).toBe('5');

    // Now ResizeObserver fires for the 840px landscape width
    act(() => {
      resizeCallbacks.forEach((cb) => cb([], {} as ResizeObserver));
    });

    const landscapePage5 = screen.getByTestId('pdf-page-5');
    expect(landscapePage5.offsetHeight).toBeGreaterThan(portraitPage5Height);
    expect(pageInput.value).toBe('5');
    expect(container.scrollTop).toBeCloseTo(
      landscapePage5.offsetTop + 0.5 * landscapePage5.offsetHeight,
      1
    );

    // Changing zoom preset to 150% also preserves page 5 at yRatio = 0.5
    fireEvent.change(screen.getByLabelText('PDF zoom level'), { target: { value: '150' } });
    const zoomedPage5 = screen.getByTestId('pdf-page-5');
    expect(pageInput.value).toBe('5');
    expect(container.scrollTop).toBeCloseTo(
      zoomedPage5.offsetTop + 0.5 * zoomedPage5.offsetHeight,
      1
    );

    unmount();
  });

  it('updates checkpoint from synced Mac state while open and preserves it on Back without overwriting', async () => {
    class MockIntersectionObserver {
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

    pdfjsMocks.getDocument.mockReturnValue({
      promise: Promise.resolve(createMockPdfDoc(10)),
      destroy: vi.fn().mockResolvedValue(undefined),
    });

    const adapter = getPlatformAdapter() as BrowserFallbackAdapter;
    const pdf: PdfDocument = {
      id: 'pdf-mac-sync',
      fileName: 'synced.pdf',
      title: 'Synced Book',
      filePath: 'pdfs/synced.pdf',
      absoluteUri: 'browser://vfs/pdfs/synced.pdf',
      fileSize: 1024 * 100,
      mtimeMs: 5000,
    };

    // Initial state on Android was page 2 (20%)
    useRssStore.getState().applyStateEvent({
      itemId: pdf.id,
      itemType: 'pdf',
      feedId: 'pdf',
      readPercentage: 15,
      pdfPosition: { page: 2, yRatio: 0.5, totalPages: 10 },
      ts: 1000,
    });

    // Meanwhile Mac synced page 7 (65%) to state/mac.ndjson before PdfReaderView mounted
    await adapter.writeTextFile(
      'state/mac.ndjson',
      JSON.stringify({
        itemId: pdf.id,
        itemType: 'pdf',
        feedId: 'pdf',
        readPercentage: 65,
        pdfPosition: { page: 7, yRatio: 0.5, totalPages: 10 },
        ts: 2000,
      }) + '\n'
    );

    const onBack = vi.fn();
    const { unmount } = render(
      <PdfReaderView
        pdf={pdf}
        isDark={false}
        onToggleTheme={vi.fn()}
        onBack={onBack}
        onToggleSave={vi.fn()}
        onToggleArchive={vi.fn()}
        onToggleNotInterested={vi.fn()}
      />
    );

    // Picks up Mac's synced page 7 checkpoint automatically
    const macCheckpointBtn = await screen.findByRole('button', {
      name: 'Previous checkpoint (p. 7 · 65%)',
    });
    expect(macCheckpointBtn).toBeInTheDocument();

    // User jumps to page 2 locally, then receives an even newer Mac update (page 9) while open
    const container = screen.getByTestId('pdf-scroll-container');
    const page2 = screen.getByTestId('pdf-page-2');
    Object.defineProperty(page2, 'offsetTop', { configurable: true, value: 1000 });
    Object.defineProperty(page2, 'offsetHeight', { configurable: true, value: 800 });

    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(useRssStore.getState().articleStates[pdf.id]?.pdfPosition?.page).toBe(2);

    const newerTs = Date.now() + 5000;
    act(() => {
      useRssStore.getState().applyStateEvent({
        itemId: pdf.id,
        itemType: 'pdf',
        feedId: 'pdf',
        readPercentage: 84,
        pdfPosition: { page: 9, yRatio: 0.4, totalPages: 10 },
        ts: newerTs,
      });
    });

    const newerMacBtn = await screen.findByRole('button', {
      name: 'Previous checkpoint (p. 9 · 84%)',
    });
    expect(newerMacBtn).toBeInTheDocument();

    // Clicking Back without scrolling after receiving the newer Mac state must NOT overwrite page 9 with page 2
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    await waitFor(() => {
      expect(onBack).toHaveBeenCalledTimes(1);
    });
    expect(useRssStore.getState().articleStates[pdf.id]?.pdfPosition).toEqual({
      page: 9,
      yRatio: 0.4,
      totalPages: 10,
    });

    // Clicking the synced Mac checkpoint button jumps accurately to page 9
    const page9 = screen.getByTestId('pdf-page-9');
    Object.defineProperty(page9, 'offsetTop', { configurable: true, value: 8000 });
    Object.defineProperty(page9, 'offsetHeight', { configurable: true, value: 1000 });

    fireEvent.click(newerMacBtn);
    expect((screen.getByLabelText('Jump to page') as HTMLInputElement).value).toBe('9');
    expect(container.scrollTop).toBe(8400);

    unmount();
  });

  it('re-aligns scrollTop when checkpoint pages resolve with different aspect ratios asynchronously', async () => {
    class MockIntersectionObserver {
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

    // Page 1 is portrait (600x800), page 4 & 5 are landscape (800x400)
    const mockDoc = {
      numPages: 8,
      destroy: vi.fn().mockResolvedValue(undefined),
      getMetadata: vi.fn().mockResolvedValue({ info: {} }),
      getPage: vi.fn().mockImplementation(async (pageNum: number) => ({
        cleanup: vi.fn(),
        getViewport: ({ scale }: { scale: number }) =>
          pageNum >= 4
            ? { width: 800 * scale, height: 400 * scale }
            : { width: 600 * scale, height: 800 * scale },
        render: vi.fn().mockReturnValue({
          cancel: vi.fn(),
          promise: Promise.resolve(),
        }),
      })),
    };
    pdfjsMocks.getDocument.mockReturnValue({
      promise: Promise.resolve(mockDoc),
      destroy: vi.fn().mockResolvedValue(undefined),
    });

    const pdf: PdfDocument = {
      id: 'pdf-mixed-aspect',
      fileName: 'mixed.pdf',
      title: 'Mixed Aspect PDF',
      filePath: 'pdfs/mixed.pdf',
      absoluteUri: 'browser://vfs/pdfs/mixed.pdf',
      fileSize: 1024 * 100,
      mtimeMs: 5000,
    };

    useRssStore.getState().applyStateEvent({
      itemId: pdf.id,
      itemType: 'pdf',
      feedId: 'pdf',
      readPercentage: 56,
      pdfPosition: { page: 5, yRatio: 0.5, totalPages: 8 },
      ts: 1000,
    });

    const { unmount } = render(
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
      expect(screen.getByTestId('pdf-page-8')).toBeInTheDocument();
    });

    const container = screen.getByTestId('pdf-scroll-container');
    installDynamicPageGeometry(container);

    const checkpointBtn = screen.getByRole('button', {
      name: 'Previous checkpoint (p. 5 · 56%)',
    });
    const initialPage5Height = screen.getByTestId('pdf-page-5').offsetHeight;

    fireEvent.click(checkpointBtn);

    // Wait for async getPage(4/5) -> onMeasurePage -> pageDims update -> re-alignment
    await waitFor(() => {
      const updatedPage5 = screen.getByTestId('pdf-page-5');
      expect(updatedPage5.offsetHeight).not.toBe(initialPage5Height);
      expect(container.scrollTop).toBeCloseTo(
        updatedPage5.offsetTop + 0.5 * updatedPage5.offsetHeight,
        1
      );
    });

    unmount();
  });
});
