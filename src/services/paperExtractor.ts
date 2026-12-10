import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import pdfWorkerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { PAPER_FEED_ID, PAPER_SOURCE_NAME, type Article } from '../types/rss';
import { countWords, normalizeAuthor } from '../utils/format';
import { sha256Hex16 } from '../utils/hash';
import { sanitizeArticleHtml, stripHtmlToText } from '../utils/sanitize';
import { truncateSummary } from './fetcher';
import { derivePdfTitle } from './pdfIndexer';

export { PAPER_FEED_ID, PAPER_SOURCE_NAME };

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export type PaperRejectionReason =
  | 'ENCRYPTED_OR_INVALID'
  | 'REQUIRES_OCR'
  | 'GARBLED_ENCODING'
  | 'UNSUITABLE_LAYOUT'
  | 'EMPTY_DOCUMENT';

export type PaperExtractResult =
  | { ok: true; article: Article; warnings: string[] }
  | { ok: false; reason: PaperRejectionReason; message: string };

export const REJECTION_MESSAGES: Record<PaperRejectionReason, string> = {
  ENCRYPTED_OR_INVALID:
    'This PDF is password-protected or corrupted and cannot be parsed.',
  EMPTY_DOCUMENT: 'No readable text was found in this PDF.',
  REQUIRES_OCR:
    "This PDF appears to be scanned and requires OCR. Use 'Import PDF' to read it in the standard PDF viewer instead.",
  GARBLED_ENCODING:
    "This PDF uses a custom font encoding that produces garbled text. Use 'Import PDF' to view it instead.",
  UNSUITABLE_LAYOUT:
    'This PDF appears to be slides or non-prose content rather than a readable paper.',
};

const SAMPLE_PAGES_LIMIT = 6;
const MARGIN_BAND_RATIO = 0.08;
const REPEATING_MARGIN_THRESHOLD = 0.4;
const FULL_WIDTH_MIN_RATIO = 0.55;
const CENTER_BAND_START = 0.45;
const CENTER_BAND_END = 0.55;
const GUTTER_SEARCH_START = 0.42;
const GUTTER_SEARCH_END = 0.58;
const GUTTER_SEARCH_STEP = 0.02;
const MAX_GUTTER_CROSSING_RATIO = 0.1;
const MIN_COLUMN_LINE_RATIO = 0.2;
const H2_FONT_RATIO = 1.25;
const H3_FONT_RATIO = 1.12;
const PARAGRAPH_GAP_RATIO = 1.35;
const INDENT_THRESHOLD_EM = 0.8;
const SHORT_LINE_MARGIN_RATIO = 0.15;
const MATH_WARNING_THRESHOLD = 0.08;

const NAMED_SECTION_REGEX =
  /^(?:abstract|introduction|related work|background|methodology|methods|approach|experiments|evaluation|results|discussion|conclusions?|future work|acknowledg(?:e)?ments?|references|appendix)(?:\s+(?:and|&)\s+[a-z\s]+)?(?:\s*[:.])?$/i;
const NUMBERED_SECTION_REGEX = /^(?:\d+(?:\.\d+)*\.?|[IVXLC]+\.)\s+[A-Z]/;
const ROMAN_NUMERAL_REGEX = /^[ivxlcdm]+$/i;
const PAGE_NUMBER_REGEX = /^\d{1,4}$/;
const VALID_WORD_TOKEN_REGEX = /^[A-Za-z][A-Za-z'-]{1,}$/;
const EDGE_PUNCTUATION_REGEX = /^[(\[{"'“‘]+|[)\]}"'”’.,;:!?]+$/g;
const GARBLED_CHAR_REGEX = /[\uFFFD\uE000-\uF8FF\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/;
const MATH_BLOCK_CHAR_REGEX = /[\u2200-\u22FF\u2190-\u21FF\u2A00-\u2AFF\u0391-\u03C9]/;
const SINGLE_MATH_OP_REGEX = /^[=<>+±×÷~≈≠≤≥∑∏∫∂∇√∞]$/;

interface RawTextItem {
  str: string;
  tx: number;
  y: number;
  width: number;
  fontSize: number;
}

export interface ExtractedLine {
  pageNumber: number;
  text: string;
  xStart: number;
  xEnd: number;
  xCenter: number;
  y: number;
  fontSize: number;
  pageHeight: number;
}

interface PositionedLine extends ExtractedLine {
  columnLeft: number;
  columnRight: number;
  bandKey: string;
}

interface SampledPageMetrics {
  pageNumber: number;
  pageHeight: number;
  lines: ExtractedLine[];
  rawText: string;
  nonWhitespaceCount: number;
  hasImageOp: boolean;
}

type HtmlBlock =
  | { tag: 'h2' | 'h3'; text: string }
  | { tag: 'p'; text: string };

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid];
  }
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isTextItem(item: unknown): item is {
  str: string;
  transform: number[];
  width?: number;
  height?: number;
} {
  return (
    Boolean(item) &&
    typeof item === 'object' &&
    typeof (item as { str?: unknown }).str === 'string' &&
    Array.isArray((item as { transform?: unknown }).transform) &&
    (item as { transform: number[] }).transform.length >= 6
  );
}

function normalizeRawItems(
  items: unknown[],
  pageHeight: number
): RawTextItem[] {
  const normalized: RawTextItem[] = [];
  for (const item of items) {
    if (!isTextItem(item)) continue;
    if (!item.str || !item.str.trim()) continue;
    const [a, b, , d, tx, ty] = item.transform;
    const fontSize = Math.hypot(a, b) || Math.abs(d) || 10;
    const y = pageHeight - ty;
    const width =
      typeof item.width === 'number' && Number.isFinite(item.width) && item.width > 0
        ? item.width
        : item.str.length * fontSize * 0.5;
    normalized.push({
      str: item.str,
      tx,
      y,
      width,
      fontSize,
    });
  }
  return normalized;
}

function joinSegmentItems(items: RawTextItem[]): ExtractedLine | null {
  if (items.length === 0) return null;
  let text = '';
  let xStart = items[0].tx;
  let xEnd = items[0].tx + items[0].width;
  let fontWeightSum = 0;
  let fontSizeWeightedSum = 0;
  let yWeightedSum = 0;

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const weight = Math.max(1, item.str.trim().length);
    fontWeightSum += weight;
    fontSizeWeightedSum += item.fontSize * weight;
    yWeightedSum += item.y * weight;
    xStart = Math.min(xStart, item.tx);
    xEnd = Math.max(xEnd, item.tx + item.width);

    if (i === 0) {
      text = item.str;
      continue;
    }

    const prev = items[i - 1];
    const prevEnd = prev.tx + prev.width;
    const gap = item.tx - prevEnd;
    const avgFontSize = (prev.fontSize + item.fontSize) / 2;
    const prevEndsWs = /\s$/.test(text);
    const currStartsWs = /^\s/.test(item.str);

    if (prevEndsWs || currStartsWs || gap <= avgFontSize * 0.15) {
      text += item.str;
    } else {
      text += ` ${item.str}`;
    }
  }

  const trimmed = text.replace(/\s+/g, ' ').trim();
  if (!trimmed) return null;

  return {
    pageNumber: 0,
    text: trimmed,
    xStart,
    xEnd,
    xCenter: (xStart + xEnd) / 2,
    y: yWeightedSum / fontWeightSum,
    fontSize: fontSizeWeightedSum / fontWeightSum,
    pageHeight: 0,
  };
}

/**
 * Stage 1: Coordinate normalization & line assembly.
 * Groups items into horizontal spans when |y1 - y2| <= 0.45 * fontSize, sorting left-to-right,
 * while splitting horizontally across column gutters so side-by-side columns remain distinct lines.
 */
export function assemblePageLines(
  items: unknown[],
  pageNumber: number,
  pageHeight: number
): ExtractedLine[] {
  const raw = normalizeRawItems(items, pageHeight);
  if (raw.length === 0) return [];

  raw.sort((a, b) => (Math.abs(a.y - b.y) > 0.01 ? a.y - b.y : a.tx - b.tx));

  const yRows: Array<{ anchorY: number; maxFontSize: number; items: RawTextItem[] }> = [];
  for (const item of raw) {
    const lastRow = yRows[yRows.length - 1];
    if (lastRow) {
      const refFont = Math.max(lastRow.maxFontSize, item.fontSize);
      if (Math.abs(item.y - lastRow.anchorY) <= 0.45 * refFont) {
        lastRow.items.push(item);
        lastRow.maxFontSize = Math.max(lastRow.maxFontSize, item.fontSize);
        continue;
      }
    }
    yRows.push({
      anchorY: item.y,
      maxFontSize: item.fontSize,
      items: [item],
    });
  }

  const lines: ExtractedLine[] = [];
  for (const row of yRows) {
    row.items.sort((a, b) => a.tx - b.tx);
    let currentSegment: RawTextItem[] = [row.items[0]];

    for (let i = 1; i < row.items.length; i++) {
      const prev = row.items[i - 1];
      const curr = row.items[i];
      const prevEnd = prev.tx + prev.width;
      const gap = curr.tx - prevEnd;
      const refFont = Math.max(prev.fontSize, curr.fontSize);

      if (gap > Math.max(refFont * 2.2, 18)) {
        const line = joinSegmentItems(currentSegment);
        if (line) {
          line.pageNumber = pageNumber;
          line.pageHeight = pageHeight;
          lines.push(line);
        }
        currentSegment = [curr];
      } else {
        currentSegment.push(curr);
      }
    }

    const tailLine = joinSegmentItems(currentSegment);
    if (tailLine) {
      tailLine.pageNumber = pageNumber;
      tailLine.pageHeight = pageHeight;
      lines.push(tailLine);
    }
  }

  return lines;
}

function normalizeMarginKey(text: string): string {
  return text.toLowerCase().replace(/\d+/g, '').replace(/\s+/g, ' ').trim();
}

function isMarginLine(line: ExtractedLine): boolean {
  if (line.pageHeight <= 0) return false;
  return (
    line.y < MARGIN_BAND_RATIO * line.pageHeight ||
    line.y > (1 - MARGIN_BAND_RATIO) * line.pageHeight
  );
}

function isStandalonePageNumber(text: string): boolean {
  const trimmed = text.trim();
  return PAGE_NUMBER_REGEX.test(trimmed) || ROMAN_NUMERAL_REGEX.test(trimmed);
}

/**
 * Stage 2: Strips standalone page numbers and repeating headers/footers in the top/bottom 8% margins.
 */
export function stripMarginsAndPageNumbers(
  pagesLines: ExtractedLine[][],
  totalPages: number
): ExtractedLine[][] {
  const marginPagesByKey = new Map<string, Set<number>>();

  for (const pageLines of pagesLines) {
    for (const line of pageLines) {
      if (!isMarginLine(line)) continue;
      const key = normalizeMarginKey(line.text);
      if (!key) continue;
      let pages = marginPagesByKey.get(key);
      if (!pages) {
        pages = new Set<number>();
        marginPagesByKey.set(key, pages);
      }
      pages.add(line.pageNumber);
    }
  }

  return pagesLines.map((pageLines) =>
    pageLines.filter((line) => {
      if (!isMarginLine(line)) return true;
      if (isStandalonePageNumber(line.text)) return false;
      const key = normalizeMarginKey(line.text);
      if (!key) return true;
      const repeatCount = marginPagesByKey.get(key)?.size ?? 0;
      if (repeatCount >= 2 && totalPages > 0 && repeatCount / totalPages > REPEATING_MARGIN_THRESHOLD) {
        return false;
      }
      return true;
    })
  );
}

function detectBestGutterX(
  bandLines: ExtractedLine[],
  minX: number,
  contentWidth: number
): number | null {
  if (bandLines.length < 2 || contentWidth <= 0) return null;

  let bestGutter: number | null = null;
  let bestCrossingRatio = Infinity;
  let bestCenterDist = Infinity;
  const midX = minX + 0.5 * contentWidth;

  for (
    let ratio = GUTTER_SEARCH_START;
    ratio <= GUTTER_SEARCH_END + 1e-6;
    ratio += GUTTER_SEARCH_STEP
  ) {
    const gutterX = minX + ratio * contentWidth;
    let crossing = 0;
    let left = 0;
    let right = 0;

    for (const line of bandLines) {
      if (line.xStart < gutterX && line.xEnd > gutterX) {
        crossing++;
      }
      if (line.xCenter < gutterX) {
        left++;
      } else {
        right++;
      }
    }

    const crossingRatio = crossing / bandLines.length;
    const leftRatio = left / bandLines.length;
    const rightRatio = right / bandLines.length;

    if (
      crossingRatio < MAX_GUTTER_CROSSING_RATIO &&
      leftRatio >= MIN_COLUMN_LINE_RATIO &&
      rightRatio >= MIN_COLUMN_LINE_RATIO
    ) {
      const centerDist = Math.abs(gutterX - midX);
      if (
        crossingRatio < bestCrossingRatio - 1e-6 ||
        (Math.abs(crossingRatio - bestCrossingRatio) <= 1e-6 && centerDist < bestCenterDist)
      ) {
        bestGutter = gutterX;
        bestCrossingRatio = crossingRatio;
        bestCenterDist = centerDist;
      }
    }
  }

  return bestGutter;
}

/**
 * Stage 3: Vertical banding and two-column gutter detection for a single page.
 */
export function reorderPageLines(pageLines: ExtractedLine[]): PositionedLine[] {
  if (pageLines.length === 0) return [];

  const sortedByY = [...pageLines].sort((a, b) =>
    Math.abs(a.y - b.y) > 0.01 ? a.y - b.y : a.xStart - b.xStart
  );

  let minX = Infinity;
  let maxX = -Infinity;
  for (const line of sortedByY) {
    minX = Math.min(minX, line.xStart);
    maxX = Math.max(maxX, line.xEnd);
  }
  const contentWidth = maxX - minX;
  if (!Number.isFinite(contentWidth) || contentWidth <= 0) {
    return sortedByY.map((line) => ({
      ...line,
      columnLeft: minX,
      columnRight: maxX,
      bandKey: `${line.pageNumber}:single`,
    }));
  }

  const centerLeft = minX + CENTER_BAND_START * contentWidth;
  const centerRight = minX + CENTER_BAND_END * contentWidth;
  const pageCenter = minX + 0.5 * contentWidth;

  const isFullWidthLine = (line: ExtractedLine, index: number): boolean => {
    const crossesCenterBand = line.xStart <= centerLeft && line.xEnd >= centerRight;
    if (!crossesCenterBand) return false;
    const span = line.xEnd - line.xStart;
    if (span > FULL_WIDTH_MIN_RATIO * contentWidth) {
      return true;
    }
    // Also treat centered headings/titles spanning the full center band as full-width
    // when no sibling column line shares the same horizontal row.
    const hasSameRowSibling = sortedByY.some(
      (other, idx) =>
        idx !== index && Math.abs(other.y - line.y) <= 0.45 * Math.max(other.fontSize, line.fontSize)
    );
    return !hasSameRowSibling && Math.abs(line.xCenter - pageCenter) <= 0.08 * contentWidth;
  };

  type Band =
    | { kind: 'full'; lines: ExtractedLine[] }
    | { kind: 'body'; lines: ExtractedLine[] };

  const bands: Band[] = [];
  for (let i = 0; i < sortedByY.length; i++) {
    const line = sortedByY[i];
    if (isFullWidthLine(line, i)) {
      const prev = bands[bands.length - 1];
      if (prev && prev.kind === 'full') {
        prev.lines.push(line);
      } else {
        bands.push({ kind: 'full', lines: [line] });
      }
    } else {
      const prev = bands[bands.length - 1];
      if (prev && prev.kind === 'body') {
        prev.lines.push(line);
      } else {
        bands.push({ kind: 'body', lines: [line] });
      }
    }
  }

  const ordered: PositionedLine[] = [];
  const resolvedGroups: Array<
    | { kind: 'single'; lines: ExtractedLine[] }
    | { kind: 'two-col'; left: ExtractedLine[]; right: ExtractedLine[] }
  > = [];

  for (const band of bands) {
    if (band.kind === 'full') {
      const prev = resolvedGroups[resolvedGroups.length - 1];
      if (prev && prev.kind === 'single') {
        prev.lines.push(...band.lines);
      } else {
        resolvedGroups.push({ kind: 'single', lines: [...band.lines] });
      }
      continue;
    }

    const gutterX = detectBestGutterX(band.lines, minX, contentWidth);
    if (gutterX === null) {
      const prev = resolvedGroups[resolvedGroups.length - 1];
      if (prev && prev.kind === 'single') {
        prev.lines.push(...band.lines);
      } else {
        resolvedGroups.push({ kind: 'single', lines: [...band.lines] });
      }
      continue;
    }

    const leftColumn: ExtractedLine[] = [];
    const rightColumn: ExtractedLine[] = [];
    for (const l of band.lines) {
      if (l.xCenter < gutterX) {
        leftColumn.push(l);
      } else {
        rightColumn.push(l);
      }
    }
    leftColumn.sort((a, b) => a.y - b.y);
    rightColumn.sort((a, b) => a.y - b.y);
    resolvedGroups.push({ kind: 'two-col', left: leftColumn, right: rightColumn });
  }

  resolvedGroups.forEach((group, groupIdx) => {
    if (group.kind === 'single') {
      let colLeft = Infinity;
      let colRight = -Infinity;
      for (const l of group.lines) {
        colLeft = Math.min(colLeft, l.xStart);
        colRight = Math.max(colRight, l.xEnd);
      }
      for (const l of group.lines) {
        ordered.push({
          ...l,
          columnLeft: colLeft,
          columnRight: colRight,
          bandKey: `${l.pageNumber}:single:${groupIdx}`,
        });
      }
      return;
    }

    if (group.left.length > 0) {
      let leftMin = Infinity;
      let leftMax = -Infinity;
      for (const l of group.left) {
        leftMin = Math.min(leftMin, l.xStart);
        leftMax = Math.max(leftMax, l.xEnd);
      }
      for (const l of group.left) {
        ordered.push({
          ...l,
          columnLeft: leftMin,
          columnRight: leftMax,
          bandKey: `${l.pageNumber}:left:${groupIdx}`,
        });
      }
    }

    if (group.right.length > 0) {
      let rightMin = Infinity;
      let rightMax = -Infinity;
      for (const l of group.right) {
        rightMin = Math.min(rightMin, l.xStart);
        rightMax = Math.max(rightMax, l.xEnd);
      }
      for (const l of group.right) {
        ordered.push({
          ...l,
          columnLeft: rightMin,
          columnRight: rightMax,
          bandKey: `${l.pageNumber}:right:${groupIdx}`,
        });
      }
    }
  });

  return ordered;
}

function classifyHeadingTag(
  line: PositionedLine,
  medianBodyFontSize: number
): 'h2' | 'h3' | null {
  if (line.fontSize >= H2_FONT_RATIO * medianBodyFontSize) {
    return 'h2';
  }
  if (line.fontSize >= H3_FONT_RATIO * medianBodyFontSize) {
    return 'h3';
  }
  const trimmed = line.text.trim();
  if (trimmed.length > 0 && trimmed.length < 100) {
    if (NAMED_SECTION_REGEX.test(trimmed)) {
      return 'h3';
    }
    if (NUMBERED_SECTION_REGEX.test(trimmed) && !/[.!?]$/.test(trimmed)) {
      return 'h3';
    }
  }
  return null;
}

function joinWrappedLineText(prevText: string, nextText: string): string {
  if (/\u00AD$/.test(prevText)) {
    return `${prevText.slice(0, -1)}${nextText}`;
  }
  if (/[a-z]-$/.test(prevText) && /^[a-z]/.test(nextText)) {
    return `${prevText.slice(0, -1)}${nextText}`;
  }
  return `${prevText} ${nextText}`;
}

function endsWithTerminalPunctuation(text: string): boolean {
  return /[.!?]["”’)\]]*$/.test(text.trim());
}

/**
 * Stage 4 & 5: De-hyphenation, paragraph/heading reconstruction, HTML assembly, and sanitization.
 */
export function buildPaperHtmlAndPlainText(lines: PositionedLine[]): {
  contentHtml: string;
  plainText: string;
  firstPageHeadingTitle?: string;
} {
  if (lines.length === 0) {
    return { contentHtml: '', plainText: '' };
  }

  const medianBodyFontSize = median(lines.map((l) => l.fontSize)) || 10;

  const spacings: number[] = [];
  for (let i = 1; i < lines.length; i++) {
    const prev = lines[i - 1];
    const curr = lines[i];
    if (prev.bandKey !== curr.bandKey) continue;
    const dy = curr.y - prev.y;
    if (dy > 0 && dy < 3.5 * curr.fontSize) {
      spacings.push(dy);
    }
  }
  const medianLineSpacing =
    spacings.length > 0 ? median(spacings) : 1.2 * medianBodyFontSize;

  // Determine largest-font block on Page 1 for title fallback
  const page1Lines = lines.filter((l) => l.pageNumber === 1);
  let firstPageHeadingTitle: string | undefined;
  if (page1Lines.length > 0) {
    const maxP1Font = Math.max(...page1Lines.map((l) => l.fontSize));
    if (maxP1Font >= 1.1 * medianBodyFontSize) {
      const titleParts: string[] = [];
      let started = false;
      for (const l of page1Lines) {
        if (Math.abs(l.fontSize - maxP1Font) <= 0.5) {
          titleParts.push(l.text);
          started = true;
        } else if (started) {
          break;
        }
      }
      const joined = titleParts.join(' ').replace(/\s+/g, ' ').trim();
      if (joined) {
        firstPageHeadingTitle = joined;
      }
    }
  }

  const blocks: HtmlBlock[] = [];
  let prevLine: PositionedLine | null = null;
  let prevTag: 'h2' | 'h3' | 'p' | null = null;

  for (const line of lines) {
    const headingTag = classifyHeadingTag(line, medianBodyFontSize);

    if (headingTag) {
      const lastBlock = blocks[blocks.length - 1];
      if (
        lastBlock &&
        lastBlock.tag === headingTag &&
        prevLine &&
        prevLine.bandKey === line.bandKey &&
        line.y - prevLine.y <= 1.8 * line.fontSize
      ) {
        lastBlock.text = joinWrappedLineText(lastBlock.text, line.text);
      } else {
        blocks.push({ tag: headingTag, text: line.text });
      }
      prevLine = line;
      prevTag = headingTag;
      continue;
    }

    const lastBlock = blocks[blocks.length - 1];
    let startNewParagraph = !lastBlock || prevTag !== 'p' || !prevLine;

    if (!startNewParagraph && prevLine) {
      const sameBand = prevLine.bandKey === line.bandKey;
      const dy = line.y - prevLine.y;

      if (sameBand && dy > PARAGRAPH_GAP_RATIO * medianLineSpacing) {
        startNewParagraph = true;
      } else if (line.xStart > line.columnLeft + INDENT_THRESHOLD_EM * line.fontSize) {
        startNewParagraph = true;
      } else {
        const colWidth = prevLine.columnRight - prevLine.columnLeft;
        const shortByRatio =
          colWidth > 0 ? (prevLine.columnRight - prevLine.xEnd) / colWidth : 0;
        if (
          endsWithTerminalPunctuation(prevLine.text) &&
          shortByRatio > SHORT_LINE_MARGIN_RATIO
        ) {
          startNewParagraph = true;
        }
      }
    }

    if (startNewParagraph || !lastBlock || lastBlock.tag !== 'p') {
      blocks.push({ tag: 'p', text: line.text });
    } else {
      lastBlock.text = joinWrappedLineText(lastBlock.text, line.text);
    }

    prevLine = line;
    prevTag = 'p';
  }

  const rawHtml = blocks
    .map((block) => `<${block.tag}>${escapeHtml(block.text)}</${block.tag}>`)
    .join('\n');
  const contentHtml = sanitizeArticleHtml(rawHtml);
  const plainText = blocks.map((b) => b.text).join('\n\n') || stripHtmlToText(contentHtml);

  return { contentHtml, plainText, firstPageHeadingTitle };
}

function evaluateReadabilityGate(
  sampled: SampledPageMetrics[],
  numPages: number
): { ok: true } | { ok: false; reason: PaperRejectionReason; message: string } {
  if (numPages === 0 || sampled.length === 0) {
    return {
      ok: false,
      reason: 'EMPTY_DOCUMENT',
      message: REJECTION_MESSAGES.EMPTY_DOCUMENT,
    };
  }

  const sampleCount = sampled.length;
  let totalNonWs = 0;
  let scannedImagePages = 0;
  let anyImageOp = false;
  let combinedText = '';
  const lineLengths: number[] = [];

  for (const page of sampled) {
    totalNonWs += page.nonWhitespaceCount;
    if (page.hasImageOp) {
      anyImageOp = true;
    }
    if (page.nonWhitespaceCount < 50 && page.hasImageOp) {
      scannedImagePages++;
    }
    combinedText += (combinedText ? '\n' : '') + page.rawText;
    for (const line of page.lines) {
      lineLengths.push(line.text.trim().length);
    }
  }

  const meanCharsPerPage = totalNonWs / sampleCount;

  if (scannedImagePages / sampleCount > 0.6 || (totalNonWs < 200 && anyImageOp)) {
    return {
      ok: false,
      reason: 'REQUIRES_OCR',
      message: REJECTION_MESSAGES.REQUIRES_OCR,
    };
  }

  if (totalNonWs < 200) {
    return {
      ok: false,
      reason: 'EMPTY_DOCUMENT',
      message: REJECTION_MESSAGES.EMPTY_DOCUMENT,
    };
  }

  if (meanCharsPerPage < 120) {
    return {
      ok: false,
      reason: 'REQUIRES_OCR',
      message: REJECTION_MESSAGES.REQUIRES_OCR,
    };
  }

  // Garbled encoding gate
  let garbledChars = 0;
  for (const ch of combinedText) {
    if (/\s/.test(ch)) continue;
    if (GARBLED_CHAR_REGEX.test(ch)) {
      garbledChars++;
    }
  }
  if (totalNonWs > 0 && garbledChars / totalNonWs > 0.12) {
    return {
      ok: false,
      reason: 'GARBLED_ENCODING',
      message: REJECTION_MESSAGES.GARBLED_ENCODING,
    };
  }

  const rawTokens = combinedText.trim().split(/\s+/).filter(Boolean);
  if (rawTokens.length > 0) {
    let validWordTokens = 0;
    for (const token of rawTokens) {
      const stripped = token.replace(EDGE_PUNCTUATION_REGEX, '');
      if (stripped && VALID_WORD_TOKEN_REGEX.test(stripped)) {
        validWordTokens++;
      }
    }
    if (validWordTokens / rawTokens.length < 0.45) {
      return {
        ok: false,
        reason: 'GARBLED_ENCODING',
        message: REJECTION_MESSAGES.GARBLED_ENCODING,
      };
    }
  }

  // Unsuitable layout gate (slides / posters / spreadsheets)
  const medianLineLen = median(lineLengths);
  if (medianLineLen < 18 && meanCharsPerPage < 350) {
    return {
      ok: false,
      reason: 'UNSUITABLE_LAYOUT',
      message: REJECTION_MESSAGES.UNSUITABLE_LAYOUT,
    };
  }

  return { ok: true };
}

function isValidPdfMetadataTitle(rawTitle: unknown): rawTitle is string {
  if (typeof rawTitle !== 'string') return false;
  const trimmed = rawTitle.trim();
  if (!trimmed) return false;
  if (/\.(pdf|docx?)$/i.test(trimmed)) return false;
  if (/^microsoft word/i.test(trimmed)) return false;
  return true;
}

function detectMathWarning(plainText: string): string | null {
  const tokens = plainText.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  let mathTokens = 0;
  for (const token of tokens) {
    if (MATH_BLOCK_CHAR_REGEX.test(token) || SINGLE_MATH_OP_REGEX.test(token)) {
      mathTokens++;
    }
  }
  if (mathTokens / tokens.length > MATH_WARNING_THRESHOLD) {
    return 'Equations and figures may be simplified in text mode.';
  }
  return null;
}

async function extractPageMetrics(
  pdfDoc: PDFDocumentProxy,
  pageNumber: number,
  checkImages: boolean
): Promise<SampledPageMetrics> {
  const page = await pdfDoc.getPage(pageNumber);
  try {
    const viewport = page.getViewport({ scale: 1 });
    const textContent = await page.getTextContent();
    const lines = assemblePageLines(textContent.items, pageNumber, viewport.height);
    const rawParts: string[] = [];
    for (const item of textContent.items) {
      if (isTextItem(item) && item.str) {
        rawParts.push(item.str);
      }
    }
    const rawText = rawParts.join(' ');
    const nonWhitespaceCount = rawText.replace(/\s+/g, '').length;

    let hasImageOp = false;
    if (checkImages && nonWhitespaceCount < 120 && typeof page.getOperatorList === 'function') {
      const opList = await page.getOperatorList();
      const paintImage = pdfjsLib.OPS?.paintImageXObject ?? 85;
      const paintInline = pdfjsLib.OPS?.paintInlineImageXObject ?? 86;
      hasImageOp = opList.fnArray.some((op) => op === paintImage || op === paintInline);
    }

    return {
      pageNumber,
      pageHeight: viewport.height,
      lines,
      rawText,
      nonWhitespaceCount,
      hasImageOp,
    };
  } finally {
    page.cleanup?.();
  }
}

/**
 * Validates readability/OCR gates and extracts single- or two-column research paper PDFs
 * into a clean semantic `Article` ready for `articles/<id>.json`.
 */
export async function parseResearchPaperPdf(
  bytes: Uint8Array,
  fileName: string,
  partialHash: string,
  onProgress?: (page: number, total: number) => void
): Promise<PaperExtractResult> {
  let pdfDoc: PDFDocumentProxy | null = null;

  try {
    try {
      const loadingTask = pdfjsLib.getDocument({ data: bytes });
      pdfDoc = await loadingTask.promise;
    } catch {
      return {
        ok: false,
        reason: 'ENCRYPTED_OR_INVALID',
        message: REJECTION_MESSAGES.ENCRYPTED_OR_INVALID,
      };
    }

    const numPages = pdfDoc.numPages;
    if (!Number.isFinite(numPages) || numPages <= 0) {
      return {
        ok: false,
        reason: 'EMPTY_DOCUMENT',
        message: REJECTION_MESSAGES.EMPTY_DOCUMENT,
      };
    }

    onProgress?.(0, numPages);

    const sampleCount = Math.min(numPages, SAMPLE_PAGES_LIMIT);
    const sampled: SampledPageMetrics[] = [];
    for (let pageNum = 1; pageNum <= sampleCount; pageNum++) {
      const metrics = await extractPageMetrics(pdfDoc, pageNum, true);
      sampled.push(metrics);
      if (pageNum % 2 === 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    }

    const gate = evaluateReadabilityGate(sampled, numPages);
    if (!gate.ok) {
      return gate;
    }

    const allPageLines: ExtractedLine[][] = new Array(numPages);
    for (const s of sampled) {
      allPageLines[s.pageNumber - 1] = s.lines;
      onProgress?.(s.pageNumber, numPages);
    }

    for (let pageNum = sampleCount + 1; pageNum <= numPages; pageNum++) {
      const metrics = await extractPageMetrics(pdfDoc, pageNum, false);
      allPageLines[pageNum - 1] = metrics.lines;
      onProgress?.(pageNum, numPages);
      if (pageNum % 2 === 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    }

    const strippedPages = stripMarginsAndPageNumbers(allPageLines, numPages);
    const orderedLines: PositionedLine[] = [];
    for (const pageLines of strippedPages) {
      orderedLines.push(...reorderPageLines(pageLines));
    }

    const { contentHtml, plainText, firstPageHeadingTitle } =
      buildPaperHtmlAndPlainText(orderedLines);

    if (!contentHtml || !plainText.trim()) {
      return {
        ok: false,
        reason: 'EMPTY_DOCUMENT',
        message: REJECTION_MESSAGES.EMPTY_DOCUMENT,
      };
    }

    const metadata = await pdfDoc.getMetadata().catch(() => null);
    const info = (metadata?.info ?? {}) as Record<string, unknown>;
    const title = isValidPdfMetadataTitle(info.Title)
      ? info.Title.trim()
      : firstPageHeadingTitle || derivePdfTitle(fileName);
    const author = normalizeAuthor(typeof info.Author === 'string' ? info.Author : undefined);

    const guid = `paper:${partialHash}`;
    const id = await sha256Hex16(guid);
    const now = Date.now();
    const summary = truncateSummary(plainText);
    const wordCount = countWords(contentHtml);

    const warnings: string[] = [];
    const mathWarning = detectMathWarning(plainText);
    if (mathWarning) {
      warnings.push(mathWarning);
    }

    const article: Article = {
      id,
      feedId: PAPER_FEED_ID,
      sourceName: PAPER_SOURCE_NAME,
      guid,
      url: '',
      title,
      ...(author ? { author } : {}),
      summary,
      contentHtml,
      wordCount,
      publishedAt: now,
      fetchedAt: now,
    };

    return { ok: true, article, warnings };
  } finally {
    if (pdfDoc) {
      await pdfDoc.destroy().catch(() => {});
    }
  }
}
