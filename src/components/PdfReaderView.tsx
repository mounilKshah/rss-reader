import {
  FormEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import pdfWorkerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist';
import {
  Archive,
  ArrowLeft,
  Bookmark,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  EyeOff,
  FileText,
  Loader2,
  Moon,
  Sun,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { useActiveReadingTimer } from '../hooks/useActiveReadingTimer';
import { measurePdfViewportPosition, usePdfReadTracker } from '../hooks/usePdfReadTracker';
import { getPlatformAdapter } from '../platform';
import { updatePdfCacheMetadata } from '../services/pdfIndexer';
import { syncRemoteStateFromDisk } from '../services/stateManager';
import { useRssStore } from '../store/useRssStore';
import type { PdfDocument, PdfPosition } from '../types/reading';
import { ReaderScrollControls } from './ReaderScrollControls';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export type PdfZoomMode =
  | 'fit'
  | '50'
  | '75'
  | '100'
  | '125'
  | '150'
  | '175'
  | '200'
  | '250';

const NUMERIC_ZOOM_PRESETS = [
  '50',
  '75',
  '100',
  '125',
  '150',
  '175',
  '200',
  '250',
] as const;

const PDF_RANGE_CHUNK_SIZE = 65536;

function createNativeRangeTransport(
  fileSize: number,
  initialChunk: Uint8Array,
  uri: string,
  readRange: (uri: string, offset: number, length: number) => Promise<Uint8Array>
) {
  let aborted = false;
  const transport = new pdfjsLib.PDFDataRangeTransport(
    fileSize,
    initialChunk,
    fileSize <= initialChunk.byteLength
  );
  transport.requestDataRange = (begin: number, end: number) => {
    const requestedLen = Math.max(0, end - begin);
    void readRange(uri, begin, requestedLen)
      .then((chunk) => {
        if (!aborted) {
          transport.onDataRange(begin, chunk);
        }
      })
      .catch(() => {
        if (!aborted) {
          transport.onDataRange(begin, new Uint8Array(0));
        }
      });
  };
  transport.abort = () => {
    aborted = true;
  };
  return transport;
}

const ZOOM_OPTIONS: Array<{ value: PdfZoomMode; label: string }> = [
  { value: 'fit', label: 'Fit Width' },
  { value: '50', label: '50%' },
  { value: '75', label: '75%' },
  { value: '100', label: '100%' },
  { value: '125', label: '125%' },
  { value: '150', label: '150%' },
  { value: '175', label: '175%' },
  { value: '200', label: '200%' },
  { value: '250', label: '250%' },
];

interface PageDimension {
  width: number;
  height: number;
}

interface PdfPageCanvasProps {
  pdfDoc: PDFDocumentProxy;
  pageNumber: number;
  cssWidth: number;
  cssHeight: number;
  scale: number;
  onMeasurePage: (pageNumber: number, width: number, height: number) => void;
}

function PdfPageCanvas({
  pdfDoc,
  pageNumber,
  cssWidth,
  cssHeight,
  scale,
  onMeasurePage,
}: PdfPageCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    let cancelled = false;
    let renderTask: RenderTask | null = null;
    let loadedPage: Awaited<ReturnType<PDFDocumentProxy['getPage']>> | null = null;

    const renderPage = async () => {
      try {
        const page = await pdfDoc.getPage(pageNumber);
        if (cancelled) {
          page.cleanup();
          return;
        }
        loadedPage = page;

        const baseViewport = page.getViewport({ scale: 1 });
        onMeasurePage(pageNumber, baseViewport.width, baseViewport.height);

        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const renderViewport = page.getViewport({ scale: scale * dpr });

        canvas.width = Math.max(1, Math.floor(renderViewport.width));
        canvas.height = Math.max(1, Math.floor(renderViewport.height));
        canvas.style.width = `${cssWidth}px`;
        canvas.style.height = `${cssHeight}px`;

        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        renderTask = page.render({
          canvas,
          canvasContext: ctx,
          viewport: renderViewport,
        });
        await renderTask.promise;
      } catch (err) {
        if (
          err &&
          typeof err === 'object' &&
          'name' in err &&
          (err as { name?: string }).name === 'RenderingCancelledException'
        ) {
          return;
        }
      }
    };

    void renderPage();

    return () => {
      cancelled = true;
      if (renderTask) {
        try {
          renderTask.cancel();
        } catch {
          // Ignore cancel errors on already finished tasks
        }
      }
      if (loadedPage) {
        try {
          loadedPage.cleanup();
        } catch {
          // Ignore cleanup errors when document is already destroyed
        }
      }
      // Explicitly release GPU backing store before unmounting
      canvas.width = 0;
      canvas.height = 0;
    };
  }, [cssHeight, cssWidth, onMeasurePage, pageNumber, pdfDoc, scale]);

  return (
    <canvas
      ref={canvasRef}
      data-testid={`pdf-canvas-${pageNumber}`}
      className="block bg-white shadow-sm"
    />
  );
}

function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!target || !(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    target.isContentEditable
  );
}

interface PdfReaderViewProps {
  pdf: PdfDocument;
  isDark: boolean;
  onToggleTheme: () => void;
  onBack: () => void;
  onToggleSave: (pdf: PdfDocument) => void;
  onToggleArchive: (pdf: PdfDocument) => void;
  onToggleNotInterested: (pdf: PdfDocument) => void;
}

export function PdfReaderView({
  pdf,
  isDark,
  onToggleTheme,
  onBack,
  onToggleSave,
  onToggleArchive,
  onToggleNotInterested,
}: PdfReaderViewProps) {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const progressBarRef = useRef<HTMLDivElement | null>(null);
  const isRestoringRef = useRef(false);
  const restoredForPdfIdRef = useRef<string | null>(null);
  const restoreReleaseRafRef = useRef<number | null>(null);
  const renderedWidthRef = useRef<number>(768);
  const liveAnchorRef = useRef<{ page: number; yRatio: number }>({ page: 1, yRatio: 0 });
  const pendingAnchorRef = useRef<{ page: number; yRatio: number } | null>(null);
  const recentJumpAnchorRef = useRef<{
    anchor: { page: number; yRatio: number };
    expiresAt: number;
  } | null>(null);
  const lastLocalPersistTsRef = useRef<number>(0);
  const lastSeenRemoteTsRef = useRef<number>(0);

  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null);
  const [totalPages, setTotalPages] = useState<number>(pdf.totalPages ?? 0);
  const [defaultDim, setDefaultDim] = useState<PageDimension>({ width: 612, height: 792 });
  const [pageDims, setPageDims] = useState<Record<number, PageDimension>>({});
  const [containerWidth, setContainerWidth] = useState<number>(768);
  const [zoomMode, setZoomMode] = useState<PdfZoomMode>('fit');
  const [activePages, setActivePages] = useState<Set<number>>(() => new Set([1, 2]));
  const [loading, setLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const loadingRef = useRef(loading);
  loadingRef.current = loading;
  const totalPagesRef = useRef(totalPages);
  totalPagesRef.current = totalPages;
  const pdfIdRef = useRef(pdf.id);
  pdfIdRef.current = pdf.id;

  const pdfState = useRssStore((s) => s.articleStates[pdf.id]);
  const [checkpointState, setCheckpointState] = useState<{
    position: PdfPosition | undefined;
    readPercentage: number;
    ts: number;
  }>(() => {
    const initial = useRssStore.getState().articleStates[pdf.id];
    const ts = initial?.pdfPositionTs ?? initial?.updatedAt ?? 0;
    lastSeenRemoteTsRef.current = ts;
    return {
      position: initial?.pdfPosition,
      readPercentage: initial?.readPercentage ?? 0,
      ts,
    };
  });

  const [currentPage, setCurrentPage] = useState<number>(1);
  const [pageInput, setPageInput] = useState<string>('1');
  const [dismissedForPdfId, setDismissedForPdfId] = useState<string | null>(null);
  const [isContainerScrolledDown, setIsContainerScrolledDown] = useState<boolean>(false);

  const scheduleReleaseRestore = useCallback(() => {
    if (restoreReleaseRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(restoreReleaseRafRef.current);
      restoreReleaseRafRef.current = null;
    }
    if (typeof requestAnimationFrame === 'function') {
      restoreReleaseRafRef.current = requestAnimationFrame(() => {
        restoreReleaseRafRef.current = null;
        isRestoringRef.current = false;
      });
    } else {
      isRestoringRef.current = false;
    }
  }, []);

  useEffect(() => {
    return () => {
      if (restoreReleaseRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(restoreReleaseRafRef.current);
      }
    };
  }, []);

  const captureAnchorForRelayout = useCallback(() => {
    const el = scrollContainerRef.current;
    if (
      !el ||
      loadingRef.current ||
      totalPagesRef.current <= 0 ||
      restoredForPdfIdRef.current !== pdfIdRef.current ||
      pendingAnchorRef.current
    ) {
      return;
    }
    const activeJump = recentJumpAnchorRef.current;
    let anchor: { page: number; yRatio: number } | null = null;
    if (activeJump && Date.now() <= activeJump.expiresAt) {
      anchor = activeJump.anchor;
    } else if (liveAnchorRef.current.page > 1 || liveAnchorRef.current.yRatio > 0) {
      anchor = { ...liveAnchorRef.current };
    } else if (el.scrollTop > 0) {
      const measured = measurePdfViewportPosition(el, totalPagesRef.current)?.position;
      anchor = measured ? { page: measured.page, yRatio: measured.yRatio } : null;
    }
    if (anchor) {
      pendingAnchorRef.current = anchor;
      recentJumpAnchorRef.current = { anchor, expiresAt: Date.now() + 1500 };
      isRestoringRef.current = true;
    }
  }, []);

  // Measure scroll container width for Fit Width scaling and preserve current page on rotation/resize
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;

    const updateWidth = () => {
      const nextWidth = el.clientWidth;
      if (nextWidth <= 0) return;
      setContainerWidth((prevWidth) => {
        if (prevWidth === nextWidth) return prevWidth;
        captureAnchorForRelayout();
        return nextWidth;
      });
    };
    updateWidth();

    window.addEventListener('resize', updateWidth);
    window.addEventListener('orientationchange', updateWidth);

    const observer =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateWidth) : null;
    observer?.observe(el);

    return () => {
      window.removeEventListener('resize', updateWidth);
      window.removeEventListener('orientationchange', updateWidth);
      observer?.disconnect();
    };
  }, [captureAnchorForRelayout]);

  // Load PDF document via native range transport (Android) or byte-range streaming URL (Tauri/Web)
  useEffect(() => {
    let cancelled = false;
    let loadedDoc: PDFDocumentProxy | null = null;
    let loadingTask: ReturnType<typeof pdfjsLib.getDocument> | null = null;

    setLoading(true);
    setLoadError(null);
    setPdfDoc(null);
    setPageDims({});
    restoredForPdfIdRef.current = null;
    pendingAnchorRef.current = null;
    recentJumpAnchorRef.current = null;
    liveAnchorRef.current = { page: 1, yRatio: 0 };
    lastLocalPersistTsRef.current = 0;

    const initial = useRssStore.getState().articleStates[pdf.id];
    const initialTs = initial?.pdfPositionTs ?? initial?.updatedAt ?? 0;
    lastSeenRemoteTsRef.current = initialTs;
    setCheckpointState({
      position: initial?.pdfPosition,
      readPercentage: initial?.readPercentage ?? 0,
      ts: initialTs,
    });

    const adapter = getPlatformAdapter();
    void syncRemoteStateFromDisk(adapter).catch(() => {});
    const targetUri = pdf.absoluteUri ?? pdf.filePath;

    const load = async () => {
      try {
        if (adapter.readPdfRange && pdf.fileSize > 0) {
          const initialLen = Math.min(PDF_RANGE_CHUNK_SIZE, pdf.fileSize);
          const initialChunk = await adapter.readPdfRange(targetUri, 0, initialLen);
          if (cancelled) return;
          const rangeTransport = createNativeRangeTransport(
            pdf.fileSize,
            initialChunk,
            targetUri,
            adapter.readPdfRange.bind(adapter)
          );
          loadingTask = pdfjsLib.getDocument({
            length: pdf.fileSize,
            range: rangeTransport,
            rangeChunkSize: PDF_RANGE_CHUNK_SIZE,
            disableRange: false,
            disableAutoFetch: true,
            disableStream: true,
          });
        } else {
          loadingTask = pdfjsLib.getDocument({
            url: adapter.getPdfStreamUrl(targetUri),
            disableAutoFetch: true,
            disableStream: false,
          });
        }

        const doc = await loadingTask.promise;
        if (cancelled) {
          await doc.destroy();
          return;
        }
        loadedDoc = doc;

        const page1 = await doc.getPage(1);
        if (cancelled) {
          await doc.destroy();
          return;
        }
        const vp1 = page1.getViewport({ scale: 1 });
        setDefaultDim({ width: vp1.width, height: vp1.height });
        setTotalPages(doc.numPages);
        setPdfDoc(doc);
        setLoading(false);

        updatePdfCacheMetadata(
          {
            relativePath: pdf.filePath,
            fileSize: pdf.fileSize,
            mtimeMs: pdf.mtimeMs,
          },
          {
            totalPages: doc.numPages,
          }
        );

        useRssStore.getState().upsertPdf({
          ...pdf,
          totalPages: doc.numPages,
        });
      } catch (err) {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : 'Failed to load PDF document');
          setLoading(false);
        }
      }
    };

    void load();

    return () => {
      cancelled = true;
      if (loadingTask) {
        void loadingTask.destroy().catch(() => {});
      }
      if (loadedDoc) {
        void loadedDoc.destroy().catch(() => {});
      }
    };
  }, [pdf.id]);

  const handlePositionChange = useCallback((position: PdfPosition) => {
    liveAnchorRef.current = { page: position.page, yRatio: position.yRatio };
    setCurrentPage(position.page);
    setPageInput(String(position.page));
  }, []);

  const shouldIgnoreTrackerScroll = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) return false;
    return el.clientWidth > 0 && el.clientWidth !== renderedWidthRef.current;
  }, []);

  const handleLocalPersist = useCallback((ts: number) => {
    lastLocalPersistTsRef.current = ts;
    lastSeenRemoteTsRef.current = Math.max(lastSeenRemoteTsRef.current, ts);
  }, []);

  const { flushCurrentPosition, syncExternalPosition } = usePdfReadTracker(
    scrollContainerRef,
    pdf.id,
    {
      totalPages,
      enabled: !loading && !loadError && totalPages > 0,
      progressBarRef,
      isRestoringRef,
      shouldIgnoreScroll: shouldIgnoreTrackerScroll,
      onLocalPersist: handleLocalPersist,
      onPositionChange: handlePositionChange,
    }
  );

  // Pick up newer Mac/remote checkpoints synced while the reader is open or loading
  useEffect(() => {
    if (!pdfState?.pdfPosition) return;
    const incomingTs = pdfState.pdfPositionTs ?? pdfState.updatedAt ?? 0;
    if (
      incomingTs > lastSeenRemoteTsRef.current &&
      incomingTs !== lastLocalPersistTsRef.current
    ) {
      lastSeenRemoteTsRef.current = incomingTs;
      setCheckpointState({
        position: pdfState.pdfPosition,
        readPercentage: pdfState.readPercentage ?? 0,
        ts: incomingTs,
      });
      setDismissedForPdfId((prev) => (prev === pdf.id ? null : prev));
      syncExternalPosition(pdfState.pdfPosition, pdfState.readPercentage ?? 0);
    }
  }, [pdf.id, pdfState, syncExternalPosition]);

  const { flushSession } = useActiveReadingTimer({
    itemId: pdf.id,
    itemType: 'pdf',
    title: pdf.title,
    sourceName: 'PDF',
    scrollContainerRef,
    enabled: !loading && !loadError && totalPages > 0,
    getCurrentPercentage: () =>
      useRssStore.getState().articleStates[pdf.id]?.readPercentage ?? 0,
    activitySignal: `${currentPage}:${zoomMode}`,
  });

  const handleBack = useCallback(async () => {
    await flushCurrentPosition();
    flushSession();
    onBack();
  }, [flushCurrentPosition, flushSession, onBack]);

  const seedActivePagesAround = useCallback(
    (centerPage: number) => {
      if (totalPages <= 0) return;
      const safe = Math.min(totalPages, Math.max(1, Math.trunc(centerPage)));
      const next = new Set<number>([safe]);
      if (safe - 1 >= 1) next.add(safe - 1);
      if (safe + 1 <= totalPages) next.add(safe + 1);
      setActivePages((prev) => {
        if (prev.size === next.size) {
          let identical = true;
          for (const item of next) {
            if (!prev.has(item)) {
              identical = false;
              break;
            }
          }
          if (identical) return prev;
        }
        return next;
      });
    },
    [totalPages]
  );

  const jumpToPage = useCallback(
    (requestedPage: number) => {
      if (totalPages <= 0) return;
      const targetPage = Math.min(totalPages, Math.max(1, Math.trunc(requestedPage)));
      const container = scrollContainerRef.current;
      const wrapper = container?.querySelector<HTMLElement>(`[data-page="${targetPage}"]`);
      isRestoringRef.current = true;
      liveAnchorRef.current = { page: targetPage, yRatio: 0 };
      recentJumpAnchorRef.current = {
        anchor: { page: targetPage, yRatio: 0 },
        expiresAt: Date.now() + 1500,
      };
      if (container && wrapper) {
        container.scrollTop = wrapper.offsetTop;
        setIsContainerScrolledDown(container.scrollTop > 200);
      }
      setCurrentPage(targetPage);
      setPageInput(String(targetPage));
      seedActivePagesAround(targetPage);
      void flushCurrentPosition(targetPage, 0);
      scheduleReleaseRestore();
    },
    [flushCurrentPosition, scheduleReleaseRestore, seedActivePagesAround, totalPages]
  );

  // Keyboard shortcuts: Escape to close, Left/Right arrows to change page
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        void handleBack();
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey || isEditableEventTarget(e.target)) {
        return;
      }
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        jumpToPage(currentPage - 1);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        jumpToPage(currentPage + 1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [currentPage, handleBack, jumpToPage]);

  // Open at the top (page 1) once page placeholders are mounted; saved checkpoint is offered via button
  useEffect(() => {
    if (loading || !pdfDoc || totalPages <= 0) return;
    if (restoredForPdfIdRef.current === pdf.id) return;
    restoredForPdfIdRef.current = pdf.id;

    const container = scrollContainerRef.current;
    if (!container) return;

    pendingAnchorRef.current = null;
    recentJumpAnchorRef.current = null;
    liveAnchorRef.current = { page: 1, yRatio: 0 };
    container.scrollTop = 0;
    setIsContainerScrolledDown(false);
    setCurrentPage(1);
    setPageInput('1');
    seedActivePagesAround(1);
  }, [loading, pdf.id, pdfDoc, seedActivePagesAround, totalPages]);

  // Cancel any recent-jump/rotation re-anchoring as soon as the user manually scrolls or touches
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const clearRecentAnchor = () => {
      recentJumpAnchorRef.current = null;
    };
    container.addEventListener('wheel', clearRecentAnchor, { passive: true });
    container.addEventListener('pointerdown', clearRecentAnchor, { passive: true });
    container.addEventListener('touchstart', clearRecentAnchor, { passive: true });
    return () => {
      container.removeEventListener('wheel', clearRecentAnchor);
      container.removeEventListener('pointerdown', clearRecentAnchor);
      container.removeEventListener('touchstart', clearRecentAnchor);
    };
  }, [loading, pdf.id]);

  // Synchronously preserve (page, yRatio) across orientation/width changes, zoom changes, and async page dimension updates
  useLayoutEffect(() => {
    renderedWidthRef.current = containerWidth;
    const container = scrollContainerRef.current;
    if (!container || loading || totalPages <= 0 || restoredForPdfIdRef.current !== pdf.id) {
      return;
    }

    const activeRecentJump =
      recentJumpAnchorRef.current && Date.now() <= recentJumpAnchorRef.current.expiresAt
        ? recentJumpAnchorRef.current.anchor
        : null;
    const anchor = pendingAnchorRef.current ?? activeRecentJump;
    if (!anchor) return;

    pendingAnchorRef.current = null;
    const targetPage = Math.min(totalPages, Math.max(1, anchor.page));
    const wrapper = container.querySelector<HTMLElement>(`[data-page="${targetPage}"]`);
    if (!wrapper || wrapper.offsetHeight <= 0) {
      scheduleReleaseRestore();
      return;
    }

    isRestoringRef.current = true;
    const targetTop =
      targetPage === 1 && anchor.yRatio <= 0 && container.scrollTop === 0
        ? 0
        : wrapper.offsetTop + anchor.yRatio * wrapper.offsetHeight;
    container.scrollTop = targetTop;
    liveAnchorRef.current = { page: targetPage, yRatio: anchor.yRatio };
    setCurrentPage(targetPage);
    setPageInput(String(targetPage));
    setIsContainerScrolledDown(container.scrollTop > 200);
    seedActivePagesAround(targetPage);
    scheduleReleaseRestore();
  }, [
    containerWidth,
    loading,
    pageDims,
    pdf.id,
    scheduleReleaseRestore,
    seedActivePagesAround,
    totalPages,
    zoomMode,
  ]);

  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const onScroll = () => {
      setIsContainerScrolledDown(container.scrollTop > 200);
    };
    onScroll();
    container.addEventListener('scroll', onScroll, { passive: true });
    return () => container.removeEventListener('scroll', onScroll);
  }, [loading, pdf.id]);

  const jumpToCheckpoint = useCallback(() => {
    const targetPosition = checkpointState.position;
    if (!targetPosition || totalPages <= 0) return;
    const container = scrollContainerRef.current;
    if (!container) return;

    const targetPage = Math.min(totalPages, Math.max(1, targetPosition.page));
    isRestoringRef.current = true;
    liveAnchorRef.current = { page: targetPage, yRatio: targetPosition.yRatio };
    recentJumpAnchorRef.current = {
      anchor: { page: targetPage, yRatio: targetPosition.yRatio },
      expiresAt: Date.now() + 1500,
    };
    seedActivePagesAround(targetPage);
    setDismissedForPdfId(pdf.id);
    setCurrentPage(targetPage);
    setPageInput(String(targetPage));

    const wrapper = container.querySelector<HTMLElement>(`[data-page="${targetPage}"]`);
    if (wrapper) {
      container.scrollTop =
        wrapper.offsetTop + targetPosition.yRatio * wrapper.offsetHeight;
      setIsContainerScrolledDown(container.scrollTop > 200);
    }
    void flushCurrentPosition(targetPage, targetPosition.yRatio);
    scheduleReleaseRestore();
  }, [
    checkpointState.position,
    flushCurrentPosition,
    pdf.id,
    scheduleReleaseRestore,
    seedActivePagesAround,
    totalPages,
  ]);

  const scrollToTop = useCallback(() => {
    const container = scrollContainerRef.current;
    isRestoringRef.current = true;
    pendingAnchorRef.current = null;
    recentJumpAnchorRef.current = null;
    liveAnchorRef.current = { page: 1, yRatio: 0 };
    if (container) {
      container.scrollTop = 0;
    }
    setIsContainerScrolledDown(false);
    setCurrentPage(1);
    setPageInput('1');
    seedActivePagesAround(1);
    void flushCurrentPosition(1, 0);
    scheduleReleaseRestore();
  }, [flushCurrentPosition, scheduleReleaseRestore, seedActivePagesAround]);

  // Single IntersectionObserver maintaining visible pages ± 1 neighbor
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container || loading || totalPages <= 0) return;

    const visiblePages = new Set<number>();
    const wrappers = Array.from(container.querySelectorAll<HTMLElement>('[data-page]'));
    if (wrappers.length === 0) return;

    const updateActiveWindow = () => {
      const next = new Set<number>();
      if (visiblePages.size === 0) {
        const seed = Math.min(totalPages, Math.max(1, liveAnchorRef.current.page));
        next.add(seed);
        if (seed - 1 >= 1) next.add(seed - 1);
        if (seed + 1 <= totalPages) next.add(seed + 1);
      } else {
        for (const p of visiblePages) {
          if (p - 1 >= 1) next.add(p - 1);
          next.add(p);
          if (p + 1 <= totalPages) next.add(p + 1);
        }
      }

      setActivePages((prev) => {
        if (prev.size === next.size) {
          let identical = true;
          for (const item of next) {
            if (!prev.has(item)) {
              identical = false;
              break;
            }
          }
          if (identical) return prev;
        }
        return next;
      });
    };

    if (typeof IntersectionObserver === 'undefined') {
      updateActiveWindow();
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const pageAttr = (entry.target as HTMLElement).dataset.page;
          const pageNum = Number(pageAttr);
          if (!Number.isFinite(pageNum) || pageNum < 1) continue;
          if (entry.isIntersecting) {
            visiblePages.add(pageNum);
          } else {
            visiblePages.delete(pageNum);
          }
        }
        updateActiveWindow();
      },
      {
        root: container,
        rootMargin: '120% 0px',
      }
    );

    for (const wrapper of wrappers) {
      observer.observe(wrapper);
    }

    return () => observer.disconnect();
  }, [loading, totalPages]);

  const handleMeasurePage = useCallback(
    (pageNumber: number, width: number, height: number) => {
      setPageDims((prev) => {
        const existing = prev[pageNumber];
        if (
          existing &&
          Math.abs(existing.width - width) < 0.5 &&
          Math.abs(existing.height - height) < 0.5
        ) {
          return prev;
        }
        // Only store overrides when aspect ratio differs materially from page 1
        const defaultRatio = defaultDim.width / Math.max(1, defaultDim.height);
        const pageRatio = width / Math.max(1, height);
        if (Math.abs(defaultRatio - pageRatio) < 0.01 && !existing) {
          return prev;
        }
        return {
          ...prev,
          [pageNumber]: { width, height },
        };
      });
    },
    [defaultDim.height, defaultDim.width]
  );

  const computePageLayout = useCallback(
    (pageNumber: number) => {
      const dims = pageDims[pageNumber] ?? defaultDim;
      let scale = 1;
      if (zoomMode === 'fit') {
        const available = Math.max(240, containerWidth - 32);
        scale = available / Math.max(1, dims.width);
      } else {
        scale = Number(zoomMode) / 100;
      }
      return {
        scale,
        cssWidth: Math.max(1, Math.round(dims.width * scale)),
        cssHeight: Math.max(1, Math.round(dims.height * scale)),
      };
    },
    [containerWidth, defaultDim, pageDims, zoomMode]
  );

  const changeZoomMode = useCallback(
    (nextMode: PdfZoomMode) => {
      captureAnchorForRelayout();
      setZoomMode(nextMode);
    },
    [captureAnchorForRelayout]
  );

  const stepZoom = useCallback(
    (direction: -1 | 1) => {
      if (zoomMode === 'fit') {
        const fitPct =
          (Math.max(240, containerWidth - 32) / Math.max(1, defaultDim.width)) * 100;
        if (direction === 1) {
          const next = NUMERIC_ZOOM_PRESETS.find((z) => Number(z) > fitPct + 5);
          changeZoomMode(next ?? '250');
        } else {
          const lower = [...NUMERIC_ZOOM_PRESETS]
            .reverse()
            .find((z) => Number(z) < fitPct - 5);
          changeZoomMode(lower ?? '50');
        }
        return;
      }

      const idx = NUMERIC_ZOOM_PRESETS.indexOf(
        zoomMode as (typeof NUMERIC_ZOOM_PRESETS)[number]
      );
      if (idx === -1) {
        changeZoomMode('100');
        return;
      }
      const nextIdx = Math.min(
        NUMERIC_ZOOM_PRESETS.length - 1,
        Math.max(0, idx + direction)
      );
      changeZoomMode(NUMERIC_ZOOM_PRESETS[nextIdx]);
    },
    [changeZoomMode, containerWidth, defaultDim.width, zoomMode]
  );

  const handleJumpSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (totalPages <= 0) return;
    const parsed = Number(pageInput.trim());
    if (!Number.isFinite(parsed)) {
      setPageInput(String(currentPage));
      return;
    }
    jumpToPage(parsed);
  };

  const readPct = pdfState?.readPercentage ?? 0;
  const isRead = readPct >= 95;
  const isSaved = pdfState?.isSaved ?? false;
  const isArchived = pdfState?.isArchived ?? false;
  const isNotInterested = pdfState?.isNotInterested ?? false;
  const checkpointPos = checkpointState.position;
  const checkpointPct = checkpointState.readPercentage;
  const hasCheckpoint =
    !loading &&
    !loadError &&
    totalPages > 0 &&
    checkpointPct < 100 &&
    Boolean(checkpointPos && (checkpointPos.page > 1 || checkpointPos.yRatio > 0.02));
  const checkpointDismissed = dismissedForPdfId === pdf.id;
  const checkpointPage = checkpointPos
    ? Math.min(totalPages, Math.max(1, checkpointPos.page))
    : 1;
  const checkpointLabel =
    hasCheckpoint && !checkpointDismissed
      ? checkpointPct > 0
        ? `Previous checkpoint (p. ${checkpointPage} · ${checkpointPct}%)`
        : `Previous checkpoint (p. ${checkpointPage})`
      : null;
  const showBackToTop =
    !loading && !loadError && totalPages > 0 && (isContainerScrolledDown || currentPage > 1);

  const pageNumbers = useMemo(
    () => Array.from({ length: totalPages }, (_, idx) => idx + 1),
    [totalPages]
  );

  return (
    <div className="flex h-screen flex-col bg-slate-100 dark:bg-slate-950">
      {/* Sticky Top Header + Progress Bar */}
      <header className="z-30 shrink-0 border-b border-slate-200/80 bg-white/95 backdrop-blur dark:border-slate-800/80 dark:bg-slate-950/95">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-2 px-3 py-2.5 sm:px-4">
          <div className="flex min-w-0 items-center gap-2">
            <button
              type="button"
              onClick={() => void handleBack()}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-sm font-medium text-slate-700 transition hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
            >
              <ArrowLeft className="h-4 w-4" />
              Back
            </button>
            <div className="hidden min-w-0 items-center gap-1.5 sm:flex">
              <FileText className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
              <span className="truncate text-sm font-medium text-slate-800 dark:text-slate-200">
                {pdf.title}
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {totalPages > 0 && (
              <div className="flex items-center gap-1 text-xs">
                <button
                  type="button"
                  aria-label="Previous page"
                  disabled={currentPage <= 1}
                  onClick={() => jumpToPage(currentPage - 1)}
                  className="rounded-md border border-slate-200 p-1 text-slate-600 transition hover:bg-slate-100 disabled:opacity-40 dark:border-slate-800 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                </button>
                <form onSubmit={handleJumpSubmit} className="flex items-center gap-1">
                  <span className="hidden text-slate-500 sm:inline dark:text-slate-400">
                    Page
                  </span>
                  <input
                    type="text"
                    inputMode="numeric"
                    aria-label="Jump to page"
                    value={pageInput}
                    onChange={(e) => setPageInput(e.target.value)}
                    className="w-12 rounded-md border border-slate-300 bg-white px-1.5 py-1 text-center text-xs font-medium tabular-nums text-slate-900 focus:border-amber-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                  />
                  <span className="tabular-nums text-slate-500 dark:text-slate-400">
                    / {totalPages}
                  </span>
                </form>
                <button
                  type="button"
                  aria-label="Next page"
                  disabled={currentPage >= totalPages}
                  onClick={() => jumpToPage(currentPage + 1)}
                  className="rounded-md border border-slate-200 p-1 text-slate-600 transition hover:bg-slate-100 disabled:opacity-40 dark:border-slate-800 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
              </div>
            )}

            <div className="inline-flex items-center overflow-hidden rounded-lg border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
              <button
                type="button"
                aria-label="Zoom out"
                disabled={zoomMode === '50'}
                onClick={() => stepZoom(-1)}
                className="px-1.5 py-1 text-slate-600 transition hover:bg-slate-100 disabled:opacity-40 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                <ZoomOut className="h-3.5 w-3.5" />
              </button>
              <select
                aria-label="PDF zoom level"
                value={zoomMode}
                onChange={(e) => changeZoomMode(e.target.value as PdfZoomMode)}
                className="bg-transparent px-1 py-1 text-xs font-medium text-slate-700 focus:outline-none dark:text-slate-300"
              >
                {ZOOM_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
              <button
                type="button"
                aria-label="Zoom in"
                disabled={zoomMode === '250'}
                onClick={() => stepZoom(1)}
                className="px-1.5 py-1 text-slate-600 transition hover:bg-slate-100 disabled:opacity-40 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                <ZoomIn className="h-3.5 w-3.5" />
              </button>
            </div>

            {isRead ? (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-xs font-medium text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300">
                <CheckCircle2 className="h-3 w-3" />
                Read
              </span>
            ) : (
              <span className="shrink-0 text-xs tabular-nums text-slate-500 dark:text-slate-400">
                {readPct}%
              </span>
            )}

            <button
              type="button"
              onClick={onToggleTheme}
              aria-label={isDark ? 'Switch to light theme' : 'Switch to dark theme'}
              className="rounded-lg p-1.5 text-slate-600 transition hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
            >
              {isDark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
          </div>
        </div>

        <div className="h-1 w-full bg-slate-200/70 dark:bg-slate-800">
          <div
            ref={progressBarRef}
            className="h-full bg-amber-500 transition-[width] duration-150 ease-out"
            style={{ width: `${readPct}%` }}
          />
        </div>
      </header>

      {/* Scrollable Virtualized PDF Page Viewport */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={scrollContainerRef}
          data-testid="pdf-scroll-container"
          style={{ overflowAnchor: 'none' }}
          className="relative flex-1 overflow-auto px-4 py-6 pb-24"
        >
          {loading && (
            <div className="mx-auto flex max-w-md flex-col items-center justify-center rounded-2xl border border-slate-200 bg-white p-10 text-center dark:border-slate-800 dark:bg-slate-900">
              <Loader2 className="mb-3 h-6 w-6 animate-spin text-amber-500" />
              <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
                Loading {pdf.title}…
              </p>
            </div>
          )}

          {loadError && (
            <div
              role="alert"
              className="mx-auto max-w-md rounded-2xl border border-rose-300 bg-rose-50 p-6 text-center text-sm text-rose-800 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-200"
            >
              <p className="font-semibold">Unable to open PDF</p>
              <p className="mt-1 text-xs">{loadError}</p>
            </div>
          )}

          {!loading && !loadError && pdfDoc && (
            <div className="mx-auto flex flex-col items-center gap-4">
              {pageNumbers.map((pageNum) => {
                const { scale, cssWidth, cssHeight } = computePageLayout(pageNum);
                const isRendered = activePages.has(pageNum);
                return (
                  <div
                    key={pageNum}
                    data-page={pageNum}
                    data-testid={`pdf-page-${pageNum}`}
                    style={{ width: `${cssWidth}px`, height: `${cssHeight}px` }}
                    className="relative flex shrink-0 items-center justify-center overflow-hidden rounded border border-slate-300/80 bg-white dark:border-slate-800"
                  >
                    {isRendered ? (
                      <PdfPageCanvas
                        pdfDoc={pdfDoc}
                        pageNumber={pageNum}
                        cssWidth={cssWidth}
                        cssHeight={cssHeight}
                        scale={scale}
                        onMeasurePage={handleMeasurePage}
                      />
                    ) : (
                      <span className="text-xs font-medium text-slate-400">
                        Page {pageNum}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <ReaderScrollControls
          checkpointLabel={checkpointLabel}
          onJumpToCheckpoint={jumpToCheckpoint}
          onDismissCheckpoint={() => setDismissedForPdfId(pdf.id)}
          showBackToTop={showBackToTop}
          onBackToTop={scrollToTop}
          className="absolute bottom-4 right-5"
        />
      </div>

      {/* Bottom Action Bar */}
      <footer className="z-30 shrink-0 border-t border-slate-200 bg-white/95 backdrop-blur dark:border-slate-800 dark:bg-slate-950/95">
        <div className="mx-auto flex max-w-3xl items-center justify-between gap-2 px-3 py-2.5 sm:px-4">
          <div className="flex flex-1 items-center gap-1.5 sm:gap-2">
            <button
              type="button"
              onClick={() => onToggleSave(pdf)}
              aria-pressed={isSaved}
              className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-medium transition sm:flex-initial sm:text-sm ${
                isSaved
                  ? 'border-amber-400 bg-amber-50 text-amber-800 dark:border-amber-600 dark:bg-amber-950/60 dark:text-amber-300'
                  : 'border-slate-200 text-slate-700 hover:bg-slate-100 dark:border-slate-800 dark:text-slate-300 dark:hover:bg-slate-900'
              }`}
            >
              <Bookmark className="h-4 w-4" />
              <span>{isSaved ? 'Saved' : 'Save'}</span>
            </button>

            <button
              type="button"
              onClick={() => onToggleArchive(pdf)}
              aria-pressed={isArchived}
              className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-medium transition sm:flex-initial sm:text-sm ${
                isArchived
                  ? 'border-emerald-400 bg-emerald-50 text-emerald-800 dark:border-emerald-600 dark:bg-emerald-950/60 dark:text-emerald-300'
                  : 'border-slate-200 text-slate-700 hover:bg-slate-100 dark:border-slate-800 dark:text-slate-300 dark:hover:bg-slate-900'
              }`}
            >
              <Archive className="h-4 w-4" />
              <span>{isArchived ? 'Archived' : 'Archive'}</span>
            </button>

            <button
              type="button"
              onClick={() => onToggleNotInterested(pdf)}
              aria-pressed={isNotInterested}
              className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-medium transition sm:flex-initial sm:text-sm ${
                isNotInterested
                  ? 'border-rose-400 bg-rose-50 text-rose-800 dark:border-rose-600 dark:bg-rose-950/60 dark:text-rose-300'
                  : 'border-slate-200 text-slate-700 hover:bg-slate-100 dark:border-slate-800 dark:text-slate-300 dark:hover:bg-slate-900'
              }`}
            >
              <EyeOff className="h-4 w-4" />
              <span className="hidden sm:inline">Not Interested</span>
              <span className="sm:hidden">Hide</span>
            </button>
          </div>
        </div>
      </footer>
    </div>
  );
}

export default PdfReaderView;
