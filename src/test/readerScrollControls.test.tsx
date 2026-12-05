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
import { resetPlatformAdapterForTests } from '../platform';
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

describe('Reader checkpoint and back-to-top controls', () => {
  const originalScrollTo = window.scrollTo;
  const originalScrollY = Object.getOwnPropertyDescriptor(window, 'scrollY');
  const originalInnerHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight');
  const originalGetContext = HTMLCanvasElement.prototype.getContext;
  const originalIntersectionObserver = globalThis.IntersectionObserver;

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
});
