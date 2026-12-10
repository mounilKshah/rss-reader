import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const pdfjsMocks = vi.hoisted(() => ({
  GlobalWorkerOptions: { workerSrc: '' },
  OPS: {
    paintImageXObject: 85,
    paintInlineImageXObject: 86,
  },
  getDocument: vi.fn(),
}));

vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => pdfjsMocks);
vi.mock('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url', () => ({
  default: '/assets/pdf.worker.min.mjs',
}));

import { App } from '../App';
import { ReaderView } from '../components/ReaderView';
import * as platformModule from '../platform';
import { BrowserFallbackAdapter } from '../platform/browserAdapter';
import { parseResearchPaperPdf } from '../services/paperExtractor';
import { loadArticlesFromDisk, loadStateFromDisk } from '../services/stateManager';
import { useRssStore } from '../store/useRssStore';
import { computePartialSha256FromBytes, sha256Hex16 } from '../utils/hash';

interface SyntheticTextItem {
  str: string;
  transform: [number, number, number, number, number, number];
  width?: number;
  height?: number;
}

interface SyntheticPageSpec {
  width?: number;
  height?: number;
  items: SyntheticTextItem[];
  fnArray?: number[];
}

function makeTextItem(
  str: string,
  tx: number,
  topY: number,
  fontSize = 10,
  pageHeight = 792,
  width?: number
): SyntheticTextItem {
  const ty = pageHeight - topY;
  return {
    str,
    transform: [fontSize, 0, 0, fontSize, tx, ty],
    width: width ?? str.length * fontSize * 0.5,
    height: fontSize,
  };
}

function mockPdfDocument(
  pages: SyntheticPageSpec[],
  metadataInfo: Record<string, unknown> = {}
) {
  const cleanupSpies = pages.map(() => vi.fn());
  const destroySpy = vi.fn().mockResolvedValue(undefined);

  const doc = {
    numPages: pages.length,
    getPage: vi.fn(async (pageNumber: number) => {
      const spec = pages[pageNumber - 1];
      const width = spec.width ?? 612;
      const height = spec.height ?? 792;
      return {
        getViewport: () => ({ width, height }),
        getTextContent: async () => ({ items: spec.items }),
        getOperatorList: async () => ({ fnArray: spec.fnArray ?? [] }),
        cleanup: cleanupSpies[pageNumber - 1],
      };
    }),
    getMetadata: async () => ({ info: metadataInfo }),
    destroy: destroySpy,
  };

  pdfjsMocks.getDocument.mockReturnValue({
    promise: Promise.resolve(doc),
  });

  return { doc, cleanupSpies, destroySpy };
}

describe('paperExtractor & Research Paper ingestion', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    localStorage.clear();
    useRssStore.getState().reset();
  });

  describe('Rejection Gates', () => {
    it('returns ENCRYPTED_OR_INVALID when pdfjs rejects encrypted or corrupted PDFs', async () => {
      const err = Object.assign(new Error('No password given'), {
        name: 'PasswordException',
      });
      pdfjsMocks.getDocument.mockReturnValue({
        promise: Promise.reject(err),
      });

      const res = await parseResearchPaperPdf(new Uint8Array([1, 2, 3]), 'locked.pdf', 'abc123');
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).toBe('ENCRYPTED_OR_INVALID');
      }
    });

    it('returns EMPTY_DOCUMENT when numPages is 0 or extracted text is below threshold without images', async () => {
      const { destroySpy } = mockPdfDocument([
        { items: [makeTextItem('Only a few words', 72, 100)] },
      ]);

      const res = await parseResearchPaperPdf(new Uint8Array([37, 80, 68, 70]), 'empty.pdf', 'h1');
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).toBe('EMPTY_DOCUMENT');
      }
      expect(destroySpy).toHaveBeenCalledTimes(1);
    });

    it('returns REQUIRES_OCR for scanned PDFs with low text and image paint operators', async () => {
      const { cleanupSpies, destroySpy } = mockPdfDocument([
        {
          items: [makeTextItem('1', 300, 760)],
          fnArray: [pdfjsMocks.OPS.paintImageXObject],
        },
        {
          items: [makeTextItem('2', 300, 760)],
          fnArray: [pdfjsMocks.OPS.paintInlineImageXObject],
        },
      ]);

      const res = await parseResearchPaperPdf(new Uint8Array([37, 80, 68, 70]), 'scan.pdf', 'h2');
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).toBe('REQUIRES_OCR');
        expect(res.message).toMatch(/Import PDF/i);
      }
      expect(cleanupSpies[0]).toHaveBeenCalled();
      expect(cleanupSpies[1]).toHaveBeenCalled();
      expect(destroySpy).toHaveBeenCalledTimes(1);
    });

    it('returns GARBLED_ENCODING when replacement chars or non-word CID tokens dominate', async () => {
      const garbledLine = '\uFFFD'.repeat(40) + ' ' + 'x9# q2$ !@# %^& *() 0x1 '.repeat(12);
      mockPdfDocument([
        {
          items: [
            makeTextItem(garbledLine, 72, 120),
            makeTextItem(garbledLine, 72, 140),
          ],
        },
      ]);

      const res = await parseResearchPaperPdf(new Uint8Array([37, 80, 68, 70]), 'cid.pdf', 'h3');
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).toBe('GARBLED_ENCODING');
      }
    });

    it('returns UNSUITABLE_LAYOUT for slide-deck-like sparse short lines', async () => {
      const slideItems = (offset: number): SyntheticTextItem[] =>
        Array.from({ length: 12 }, (_, i) =>
          makeTextItem(`Slide point ${i + offset}`, 100, 120 + i * 28, 14)
        );
      mockPdfDocument([{ items: slideItems(1) }, { items: slideItems(20) }]);

      const res = await parseResearchPaperPdf(
        new Uint8Array([37, 80, 68, 70]),
        'slides.pdf',
        'h4'
      );
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).toBe('UNSUITABLE_LAYOUT');
      }
    });
  });

  describe('Layout Reconstruction & De-hyphenation', () => {
    it('preserves reading order, headings, paragraph breaks, and soft vs intentional hyphens in single-column papers', async () => {
      const items: SyntheticTextItem[] = [
        makeTextItem('1. Introduction', 72, 100, 13, 792, 140),
        makeTextItem('Modern distributed systems rely on efficient consensus algo-', 72, 130, 10, 792, 420),
        makeTextItem('rithms across geo-replicated clusters using state-of-the-art', 72, 144, 10, 792, 440),
        makeTextItem('protocols.', 72, 158, 10, 792, 60),
        // Paragraph gap (dy = 28 > 1.35 * 14)
        makeTextItem('Furthermore, careful evaluation demonstrates substantial latency', 72, 186, 10, 792, 440),
        makeTextItem('improvements when batching concurrent operations together cleanly.', 72, 200, 10, 792, 430),
      ];
      mockPdfDocument([{ items }], {
        Title: 'Consensus in Practice',
        Author: 'Ada Lovelace <ada@example.com>',
      });

      const res = await parseResearchPaperPdf(
        new Uint8Array([1, 2, 3, 4]),
        'consensus-paper.pdf',
        'deadbeef00112233'
      );

      expect(res.ok).toBe(true);
      if (!res.ok) return;

      expect(res.article.id).toBe(await sha256Hex16('paper:deadbeef00112233'));
      expect(res.article.feedId).toBe('paper');
      expect(res.article.sourceName).toBe('Research Papers');
      expect(res.article.guid).toBe('paper:deadbeef00112233');
      expect(res.article.url).toBe('');
      expect(res.article.title).toBe('Consensus in Practice');
      expect(res.article.author).toBe('Ada Lovelace');

      expect(res.article.contentHtml).toContain('<h2>1. Introduction</h2>');
      expect(res.article.contentHtml).toContain('algorithms across geo-replicated clusters');
      expect(res.article.contentHtml).toContain('state-of-the-art protocols.');
      expect(res.article.contentHtml).toContain('<p>Furthermore, careful evaluation');
    });

    it('reconstructs hybrid Page 1 (full-width Title + Abstract above two-column body) and strips headers/footers', async () => {
      const page1Items: SyntheticTextItem[] = [
        // Top running header (< 8% of 792 = 63.36)
        makeTextItem('Proceedings of Systems Conf 2026', 180, 30, 9, 792, 220),
        // Full-width Title (> 55% or centered across center band)
        makeTextItem('Scalable Graph Streaming Architectures', 100, 90, 18, 792, 410),
        // Full-width Abstract heading + lines
        makeTextItem('Abstract', 72, 130, 12, 792, 70),
        makeTextItem(
          'This paper presents a unified streaming architecture for dynamic graphs across large clusters.',
          72,
          150,
          10,
          792,
          470
        ),
        makeTextItem(
          'Our experiments show significant throughput gains across diverse real-world graph workloads.',
          72,
          164,
          10,
          792,
          470
        ),
        // Left column body (x: 72..282)
        makeTextItem('1. Background', 72, 210, 11, 792, 110),
        makeTextItem('Left column first line explains the motivation', 72, 230, 10, 792, 210),
        makeTextItem('behind incremental graph computation engines.', 72, 244, 10, 792, 200),
        // Right column body (x: 320..530) at same Y coordinates
        makeTextItem('2. Architecture', 320, 210, 11, 792, 110),
        makeTextItem('Right column describes the partitioned storage', 320, 230, 10, 792, 210),
        makeTextItem('layer and asynchronous worker scheduling design.', 320, 244, 10, 792, 215),
        // Bottom page number (> 92% of 792 = 728.64)
        makeTextItem('1', 300, 760, 9, 792, 8),
      ];

      const page2Items: SyntheticTextItem[] = [
        makeTextItem('Proceedings of Systems Conf 2026', 180, 30, 9, 792, 220),
        makeTextItem(
          'Continuation of evaluation benchmarks comparing memory overhead across multiple workloads.',
          72,
          120,
          10,
          792,
          460
        ),
        makeTextItem('2', 300, 760, 9, 792, 8),
      ];

      mockPdfDocument(
        [{ items: page1Items }, { items: page2Items }],
        { Title: 'Microsoft Word - draft_final.docx' }
      );

      const progressCalls: Array<[number, number]> = [];
      const res = await parseResearchPaperPdf(
        new Uint8Array([10, 20, 30]),
        'scalable_graph_paper.pdf',
        '1122334455667788',
        (p, total) => progressCalls.push([p, total])
      );

      expect(res.ok).toBe(true);
      if (!res.ok) return;

      // Invalid Word metadata Title falls back to Page 1 largest-font heading
      expect(res.article.title).toBe('Scalable Graph Streaming Architectures');
      expect(progressCalls).toContainEqual([0, 2]);
      expect(progressCalls).toContainEqual([1, 2]);
      expect(progressCalls).toContainEqual([2, 2]);

      // Running header and page numbers stripped
      expect(res.article.contentHtml).not.toContain('Proceedings of Systems Conf 2026');

      // Reading order: Title -> Abstract -> Left Column -> Right Column -> Page 2
      const html = res.article.contentHtml;
      const idxTitle = html.indexOf('Scalable Graph Streaming Architectures');
      const idxAbstract = html.indexOf('unified streaming architecture');
      const idxLeft = html.indexOf('Left column first line');
      const idxRight = html.indexOf('Right column describes');
      const idxPage2 = html.indexOf('Continuation of evaluation');

      expect(idxTitle).toBeGreaterThan(-1);
      expect(idxAbstract).toBeGreaterThan(idxTitle);
      expect(idxLeft).toBeGreaterThan(idxAbstract);
      expect(idxRight).toBeGreaterThan(idxLeft);
      expect(idxPage2).toBeGreaterThan(idxRight);
    });

    it('attaches non-blocking math warning when > 8% of tokens are math symbols', async () => {
      const prose =
        'Consider the convex optimization objective over high-dimensional vector spaces with strong convergence guarantees under standard smoothness assumptions.';
      const math = '∀ ∈ ∑ ∏ ∫ ∂ ∇ ∞ ≈ ≠ ≤ ≥';
      mockPdfDocument([
        {
          items: [
            makeTextItem(`${prose} ${math}`, 72, 120, 10, 792, 460),
            makeTextItem(`${prose} ${math}`, 72, 136, 10, 792, 460),
          ],
        },
      ]);

      const res = await parseResearchPaperPdf(new Uint8Array([1, 2]), 'math.pdf', 'mathhash');
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.warnings).toContain('Equations and figures may be simplified in text mode.');
    });
  });

  describe('Store, Persistence & UI Integration', () => {
    it('rejected PDF writes zero files to articles/ and zero events to state/', async () => {
      const adapter = new BrowserFallbackAdapter('mac', false);
      vi.spyOn(adapter, 'pickPdfBytes').mockResolvedValue({
        cancelled: false,
        name: 'scanned.pdf',
        bytes: new Uint8Array([37, 80, 68, 70]),
        fileSize: 4,
      });

      mockPdfDocument([
        {
          items: [makeTextItem('p1', 300, 750)],
          fnArray: [pdfjsMocks.OPS.paintImageXObject],
        },
      ]);

      const outcome = await useRssStore.getState().importResearchPaper(adapter);
      expect(outcome.cancelled).toBe(false);
      if (!outcome.cancelled) {
        expect(outcome.ok).toBe(false);
        if (!outcome.ok) {
          expect(outcome.reason).toBe('REQUIRES_OCR');
        }
      }

      expect(await adapter.listDir('articles')).toEqual([]);
      expect(await adapter.listDir('state')).toEqual([]);
      expect(useRssStore.getState().articles).toEqual([]);
    });

    it('accepted PDF writes articles/<id>.json, emits isDeleted: false, and clears prior tombstones on re-import', async () => {
      const adapter = new BrowserFallbackAdapter('mac', false);
      const pdfBytes = new Uint8Array([37, 80, 68, 70, 45, 49, 46, 55]);
      vi.spyOn(adapter, 'pickPdfBytes').mockResolvedValue({
        cancelled: false,
        name: 'distributed-kv.pdf',
        bytes: pdfBytes,
        fileSize: pdfBytes.byteLength,
      });

      const sampleBody =
        'Distributed key value stores require deterministic replication and fault tolerance across nodes. '.repeat(
          4
        );
      mockPdfDocument(
        [
          {
            items: [
              makeTextItem('Distributed KV Stores', 72, 100, 16, 792, 240),
              makeTextItem(sampleBody, 72, 140, 10, 792, 460),
            ],
          },
        ],
        { Title: 'Distributed KV Stores', Author: 'Grace Hopper' }
      );

      const expectedPartialHash = await computePartialSha256FromBytes(pdfBytes);
      const expectedId = await sha256Hex16(`paper:${expectedPartialHash}`);

      // Simulate prior deletion tombstone
      useRssStore.getState().applyStateEvent({
        itemId: expectedId,
        articleId: expectedId,
        itemType: 'article',
        feedId: 'paper',
        isDeleted: true,
        ts: 1000,
      });

      const outcome = await useRssStore.getState().importResearchPaper(adapter);
      expect(outcome.cancelled).toBe(false);
      if (!outcome.cancelled && outcome.ok) {
        expect(outcome.article.id).toBe(expectedId);
        expect(outcome.article.feedId).toBe('paper');
        expect(outcome.article.sourceName).toBe('Research Papers');
        expect(outcome.article.url).toBe('');
      }

      const diskArticles = await loadArticlesFromDisk(adapter);
      expect(diskArticles.map((a) => a.id)).toEqual([expectedId]);

      const diskStates = await loadStateFromDisk(adapter);
      expect(diskStates[expectedId]?.isDeleted).toBe(false);
      expect(useRssStore.getState().articleStates[expectedId]?.isDeleted).toBe(false);
    });

    it('hides Open Original in ReaderView when url is empty and integrates Feeds card + FilterBar', async () => {
      const adapter = new BrowserFallbackAdapter('mac', false);
      vi.spyOn(platformModule, 'getPlatformAdapter').mockReturnValue(adapter);

      const pdfBytes = new Uint8Array([37, 80, 68, 70, 99, 100]);
      vi.spyOn(adapter, 'pickPdfBytes').mockResolvedValue({
        cancelled: false,
        name: 'neural-scaling.pdf',
        bytes: pdfBytes,
        fileSize: pdfBytes.byteLength,
      });

      const bodyText =
        'Scaling laws predict model loss smoothly across compute and dataset budgets over orders of magnitude. '.repeat(
          4
        );
      mockPdfDocument(
        [
          {
            items: [
              makeTextItem('Neural Scaling Laws', 72, 100, 16, 792, 220),
              makeTextItem(bodyText, 72, 140, 10, 792, 460),
            ],
          },
        ],
        { Title: 'Neural Scaling Laws', Author: 'Jared Kaplan' }
      );

      render(createElement(App));

      // Switch to Feeds tab
      const feedsTab = await screen.findByRole('button', { name: /^Feeds$/i });
      fireEvent.click(feedsTab);

      const selectBtn = await screen.findByRole('button', {
        name: /Select Research Paper PDF/i,
      });
      fireEvent.click(selectBtn);

      // Success banner shows title and Open Paper button
      const openPaperBtn = await screen.findByRole('button', { name: /Open Paper/i });
      expect(screen.getByText('Neural Scaling Laws')).toBeInTheDocument();

      // Click Open Paper -> opens ReaderView without Open Original link
      fireEvent.click(openPaperBtn);
      await waitFor(() => {
        expect(screen.getByTestId('reader-content')).toBeInTheDocument();
      });
      expect(screen.queryByRole('link', { name: /Open Original/i })).not.toBeInTheDocument();
      expect(screen.getAllByText('Research Papers').length).toBeGreaterThan(0);

      // Go back to Inbox and verify FilterBar Source shows "Research Papers"
      fireEvent.click(screen.getByRole('button', { name: /Back/i }));
      fireEvent.click(screen.getByRole('button', { name: /Inbox/i }));

      const sourceBtn = await screen.findByRole('button', { name: /Source/i });
      fireEvent.click(sourceBtn);
      expect(await screen.findByLabelText(/Research Papers/i)).toBeInTheDocument();
    });

    it('ReaderView renders sourceName and omits Open Original when article.url is empty', () => {
      const paperArticle = {
        id: 'paper1234567890ab',
        feedId: 'paper',
        sourceName: 'Research Papers',
        guid: 'paper:hash',
        url: '',
        title: 'Standalone Paper',
        author: 'Alan Turing',
        summary: 'Summary text',
        contentHtml: '<p>Paper body content.</p>',
        wordCount: 3,
        publishedAt: Date.now(),
        fetchedAt: Date.now(),
      };

      render(
        createElement(ReaderView, {
          article: paperArticle,
          isDark: false,
          onToggleTheme: vi.fn(),
          onBack: vi.fn(),
          onToggleSave: vi.fn(),
          onToggleArchive: vi.fn(),
          onToggleNotInterested: vi.fn(),
        })
      );

      expect(screen.getAllByText('Research Papers').length).toBeGreaterThan(0);
      expect(screen.queryByRole('link', { name: /Open Original/i })).not.toBeInTheDocument();
    });
  });
});
