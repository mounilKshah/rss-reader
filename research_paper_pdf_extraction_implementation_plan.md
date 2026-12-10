# Implementation Document: Research Paper PDF Text Extraction

## 1. Overview & Goals

### Problem Statement
While the app already supports reading PDFs via `PdfReaderView`, academic and research papers are frequently formatted in dense two-column layouts. Reading two-column PDFs on mobile screens (Android) requires constant horizontal panning and zooming, leading to a poor reading experience.

### Solution
Add a dedicated **Parse Research Paper (PDF)** section inside the **Feeds** tab that:
1. Accepts a user-selected PDF file on macOS (Tauri), Android (Capacitor), or Web (Browser).
2. Runs a fast **pre-flight readability gate** using `pdfjs-dist` to reject encrypted, corrupted, scanned (OCR-required), garbled-encoding, or non-prose PDFs.
3. Extracts and reflows single- and two-column text into clean, semantic HTML.
4. Saves the result as a standard `Article` record (`articles/<id>.json`) so it automatically syncs via Syncthing and inherits `ReaderView`, `useReadTracker`, `useActiveReadingTimer`, `FilterBar`, the Reading Dashboard, and macOS semantic clustering.

### Non-Goals
- **No OCR:** Scanned image-only PDFs are explicitly rejected with a clear message directing the user to the standard *Import PDF* flow.
- **No LaTeX/Figure Reconstruction:** Complex vector diagrams, multi-column tables, and display equations are not converted to images or MathML in v1.

---

## 2. Data Model & Storage Integration

This feature requires **zero breaking changes** to the Syncthing folder layout or `Article` schema.

| Field / Path | Value / Behavior |
| --- | --- |
| **File Path** | `<syncRoot>/articles/<id>.json` |
| **`id`** | `SHA-256("paper:" + partialPdfSha256)[:16]` (deterministic; re-importing the same PDF deduplicates or restores it) |
| **`feedId`** | `"paper"` |
| **`sourceName`** | `"Research Papers"` |
| **`guid`** | `"paper:" + partialPdfSha256` |
| **`url`** | `""` (empty string; `ReaderView` hides `Open Original` when `url` is empty) |
| **`title`** | Extracted from PDF metadata `info.Title` (if valid) or Page 1 largest-font heading; fallback to sanitized filename |
| **`author`** | Extracted from `info.Author` (via `normalizeAuthor()`) or Page 1 byline block |
| **`summary`** | First `500` characters of extracted plain text via `truncateSummary()` |
| **`contentHtml`** | Semantic HTML (`<h2>`, `<h3>`, `<p>`, `<ul>`, `<blockquote>`), sanitized via `sanitizeArticleHtml()` |
| **`wordCount`** | Computed via `countWords(contentHtml)` |
| **`publishedAt` / `fetchedAt`** | Current timestamp (`Date.now()`) so newly parsed papers sort to the top of Inbox |
| **Initial State Event** | Appends `{ itemId: id, isDeleted: false, ts }` to `state/<deviceId>.ndjson` (enters **Inbox**) |

> **Retention & Cleanup:** Because papers are stored in `articles/<id>.json`, they obey the existing `90-day` retention pruning on macOS unless marked `isSaved: true`, and are cleared by `Delete All Articles & Files` unless saved.

---

## 3. Platform Adapter Changes (`src/platform/`)

To avoid copying rejected PDFs into `<syncRoot>/pdfs/`, add a lightweight file-picking method to `PlatformAdapter` that reads raw bytes directly into memory for parsing.

### 3.1 Interface Update (`src/platform/adapter.ts`)
```ts
export interface PickedPdfBytes {
  cancelled: boolean;
  name?: string;
  bytes?: Uint8Array;
  fileSize?: number;
}

export interface PlatformAdapter {
  // ...existing methods...
  pickPdfBytes(): Promise<PickedPdfBytes>;
}
```

### 3.2 Platform Implementations
1. **`TauriPlatformAdapter` (`src/platform/tauriAdapter.ts`):**
   - Use `@tauri-apps/plugin-dialog` `open({ filters: [{ name: 'PDF', extensions: ['pdf'] }] })`.
   - Read bytes via `@tauri-apps/plugin-fs` `readFile(selectedPath)` (enforce a soft size guard, e.g., `50 MiB`, before loading).
2. **`CapacitorPlatformAdapter` (`src/platform/capacitorAdapter.ts`):**
   - Reuse DOM `<input type="file" accept="application/pdf,.pdf">` (`file.arrayBuffer()`) as the primary cross-version path, or add a `pickPdfBytes` / `copyTempPdf` helper on `PdfBridgePlugin` if streaming large files is needed.
3. **`BrowserFallbackAdapter` (`src/platform/browserAdapter.ts`):**
   - Trigger hidden `<input type="file" accept="application/pdf,.pdf">` and read `new Uint8Array(await file.arrayBuffer())`.

---

## 4. Readability & OCR Rejection Gate (`src/services/paperExtractor.ts`)

Before running full layout reconstruction, sample up to the **first 6 pages** (or all pages if `numPages <= 6`) and evaluate four rejection gates.

### 4.1 Rejection Error Codes
```ts
export type PaperRejectionReason =
  | 'ENCRYPTED_OR_INVALID'
  | 'REQUIRES_OCR'
  | 'GARBLED_ENCODING'
  | 'UNSUITABLE_LAYOUT'
  | 'EMPTY_DOCUMENT';

export type PaperExtractResult =
  | { ok: true; article: Article; warnings: string[] }
  | { ok: false; reason: PaperRejectionReason; message: string };
```

### 4.2 Gate Heuristics

| Gate | Detection Heuristic | User-Facing Message |
| --- | --- | --- |
| **`ENCRYPTED_OR_INVALID`** | `pdfjs-dist` throws `PasswordException` or `InvalidPDFException`. | *"This PDF is password-protected or corrupted and cannot be parsed."* |
| **`EMPTY_DOCUMENT`** | `numPages === 0` or total extracted non-whitespace characters across sampled pages `< 200`. | *"No readable text was found in this PDF."* |
| **`REQUIRES_OCR`** | Mean non-whitespace chars/page `< 120`, **OR** `> 60%` of sampled pages have `< 50` chars while containing image paint ops (`OPS.paintImageXObject` / `OPS.paintInlineImageXObject` from `page.getOperatorList()`). | *"This PDF appears to be scanned and requires OCR. Use 'Import PDF' to read it in the standard PDF viewer instead."* |
| **`GARBLED_ENCODING`** | `> 12%` of chars are `\uFFFD`, Private Use Area (`\uE000–\uF8FF`), or control chars; **OR** `< 45%` of whitespace-separated tokens match `/^[A-Za-z][A-Za-z'-]{1,}$/` (catches broken CID font maps). | *"This PDF uses a custom font encoding that produces garbled text. Use 'Import PDF' to view it instead."* |
| **`UNSUITABLE_LAYOUT`** | Median line length `< 18` chars AND mean chars/page `< 350` (indicates slide decks, posters, or pure spreadsheets). | *"This PDF appears to be slides or non-prose content rather than a readable paper."* |

---

## 5. Two-Column Text Extraction Pipeline (`src/services/paperExtractor.ts`)

Use `pdfjs-dist` (`legacy/build/pdf.mjs` + existing Web Worker) to read `TextContent` items (`str`, `transform: [a, b, c, d, tx, ty]`, `width`, `height`, `fontName`).

### Stage 1: Coordinate Normalization & Line Assembly
- Convert PDF bottom-left origin `(tx, ty)` to top-down coordinates: `y = pageHeight - ty`, `fontSize = Math.hypot(a, b) || Math.abs(d) || 10`.
- Filter out empty whitespace-only items.
- Group items into horizontal spans/lines when `|y1 - y2| <= 0.45 * fontSize`, sorting left-to-right by `tx`.

### Stage 2: Header, Footer & Page Number Stripping
- Identify candidate margin lines in the top `8%` and bottom `8%` of `pageHeight`.
- Strip lines that:
  - Match standalone page numbers (`/^\d{1,4}$/` or Roman numerals `/^[ivxlcdm]+$/i`).
  - Have normalized text (lowercased, digits stripped) repeating on `> 40%` of pages (running headers, conference footers, copyright notices).

### Stage 3: Vertical Banding & Two-Column Gutter Detection
Research papers frequently mix full-width sections (Title, Abstract, full-width figures/tables) with two-column body text on the same page.
1. Compute the printable content bounds `[minX, maxX]` and `contentWidth = maxX - minX`.
2. Mark any line as **full-width** if it crosses the center band `[minX + 0.45 * contentWidth, minX + 0.55 * contentWidth]` AND spans `> 55%` of `contentWidth`.
3. Partition the page vertically at each full-width line into alternating **full-width bands** and **body bands**.
4. For each body band:
   - Scan candidate gutter X-coordinates between `42%` and `58%` of `contentWidth` (in `2%` steps).
   - A valid two-column gutter exists if at least one candidate X has `< 10%` of band lines crossing it, with substantial text (`>= 20%` of band lines) on both the left and right sides.
   - If a gutter is found, partition lines into `leftColumn` (`xCenter < gutterX`) and `rightColumn` (`xCenter >= gutterX`), emitting all of `leftColumn` top-to-bottom followed by `rightColumn` top-to-bottom.
   - Otherwise, emit the band in single-column top-to-bottom order.

### Stage 4: De-Hyphenation, Paragraphs & Headings
- Compute document-wide `medianBodyFontSize` and `medianLineSpacing`.
- **Heading Detection:** Promote a line to `<h2>` if `fontSize >= 1.25 * medianBodyFontSize`, or `<h3>` if `fontSize >= 1.12 * medianBodyFontSize` OR it matches common numbered/titled paper sections (e.g., `/^(abstract|introduction|related work|methodology|results|discussion|conclusion|references|\d+(\.\d+)*\.?\s+[A-Z])/i` with length `< 100` chars).
- **Paragraph Boundaries:** Start a new `<p>` when:
  - Vertical gap `dy > 1.35 * medianLineSpacing`, OR
  - Line is indented (`tx > columnLeft + 0.8 * fontSize`), OR
  - Previous line ended with terminal punctuation (`.`, `?`, `!`) and fell short of the column right margin by `> 15%`.
- **De-Hyphenation:** When joining consecutive lines within a paragraph, if line *i* ends with `/[a-z]-$/` and line *i+1* starts with `/^[a-z]/`, remove the trailing hyphen and concatenate without a space; otherwise join with a single space.

### Stage 5: Metadata, HTML Assembly & Sanitization
- **Title:** Use `metadata.info.Title` if non-empty and not a raw filename/artifact (`!(/\.(pdf|docx?)$/i.test(t) || /^microsoft word/i.test(t))`). Otherwise, use the largest-font block on Page 1; fallback to `derivePdfTitle(filename)`.
- **Author:** Use `normalizeAuthor(metadata.info.Author)` if present; otherwise omit.
- **HTML Output:** Escape all text nodes, wrap in semantic `<p>`, `<h2>`, `<h3>` tags, and pass through `sanitizeArticleHtml()` (`src/utils/sanitize.ts`).
- **Math/Table Warning:** If `> 8%` of tokens are isolated single-character math symbols or Unicode math blocks (`\u2200–\u22FF`), attach a non-blocking warning (`"Equations and figures may be simplified in text mode."`).

---

## 6. Store & Sync Integration (`src/store/useRssStore.ts`)

Add a new store action `importResearchPaper(adapter: PlatformAdapter, onProgress?: (p: number, total: number) => void)`:

1. Call `adapter.pickPdfBytes()`. If `cancelled`, return early.
2. Compute `partialHash` (using the same 64 KB head + 64 KB tail + 8-byte size SHA-256 algorithm in JS via `src/utils/hash.ts` so IDs are deterministic across platforms).
3. Run `parseResearchPaperPdf(bytes, name, partialHash, onProgress)`.
4. If `!result.ok`, return the rejection result to the UI without touching disk.
5. Write `articles/${article.id}.json` via `adapter.writeTextFile()`.
6. Upsert `article` into Zustand `articles` state.
7. Append state event `{ itemId: article.id, isDeleted: false, ts: Date.now() }` via `appendStateEvent()`.
8. If `isMacClusteringSupported(adapter)` and auto-clustering is enabled, enqueue a background clustering run so the paper receives a semantic topic cluster.

---

## 7. UI & UX Specification

### 7.1 Feeds Tab Section (`src/components/FeedManager.tsx`)
Add a dedicated **"Parse Research Paper (PDF)"** card in the Feeds tab (positioned alongside *Save Article URL* and *Import PDF*):
- **Description:** *"Extract text from single- or two-column research paper PDFs into a mobile-friendly article. Scanned PDFs requiring OCR will be rejected."*
- **Primary Action Button:** `Select Research Paper PDF` (disabled while parsing).
- **Progress State:** Inline progress bar / text (`"Analyzing readability..."` -> `"Extracting page 4 of 14..."`).
- **Rejection Banner (Error):** Red/amber alert displaying the specific rejection reason (e.g., `REQUIRES_OCR`) with a subtle hint to use **Import PDF** instead.
- **Success Banner:** Green confirmation showing the extracted title, word count, optional math/figure warning, and an **`Open Paper`** button that immediately opens `ReaderView`.

### 7.2 Reader & Filtering (`ReaderView.tsx`, `FilterBar.tsx`)
- **`FilterBar`:** Papers automatically appear under **Source -> `Research Papers`** and **Content Type -> `Articles`**.
- **`ReaderView`:** Hide the `Open Original` footer button when `article.url` is empty. All other features (scroll progress, checkpoints, active reading timer, triage bar, topic pills) work out of the box.

---

## 8. Performance & Edge Cases

- **Main-Thread Responsiveness:** Yield to the event loop (`await new Promise((r) => setTimeout(r, 0))`) every 2 pages during extraction so the progress UI updates smoothly on Android WebView.
- **Memory Cleanup:** Explicitly call `page.cleanup()` after extracting each page and `pdfDoc.destroy()` in a `finally` block to release `pdfjs-dist` worker memory.
- **File Size Cap:** Reject PDFs larger than `50 MiB` before loading into `Uint8Array` to prevent Android WebView OOM crashes.
- **Duplicate Imports:** Because `id` is derived from `partialPdfSha256`, re-importing an already-parsed paper overwrites `articles/<id>.json` cleanly and clears any prior `isDeleted: true` tombstone.

---

## 9. Testing Strategy (Vitest)

Add `src/test/paperExtractor.test.ts` covering:
1. **Rejection Gates:**
   - Scanned PDF fixture (low char count + `OPS.paintImageXObject`) -> `REQUIRES_OCR`.
   - Garbled CID font fixture (high `\uFFFD` / non-word ratio) -> `GARBLED_ENCODING`.
   - Slide deck fixture (short lines, sparse text) -> `UNSUITABLE_LAYOUT`.
   - Empty / invalid bytes -> `ENCRYPTED_OR_INVALID` / `EMPTY_DOCUMENT`.
2. **Layout Engine (Synthetic `TextItem` Coordinates):**
   - Single-column article -> preserves reading order and paragraph breaks.
   - Hybrid Page 1 (full-width Title + Abstract above two-column body) -> reads Title -> Abstract -> Left Column -> Right Column.
   - Repeating running headers/footers and page numbers -> stripped cleanly.
   - Soft hyphenation across line breaks (`algo-\nrithm` -> `algorithm`) vs. intentional hyphens (`state-of-the-art`).
3. **Store Integration:**
   - Rejected PDF writes zero files to `articles/` and zero events to `state/`.
   - Accepted PDF writes `articles/<id>.json`, sets `feedId: "paper"`, and emits `isDeleted: false`.

---

## 10. Implementation Checklist

- [ ] **Phase 1 — Platform & Hashing:** Add `pickPdfBytes()` to `PlatformAdapter`, `TauriPlatformAdapter`, `CapacitorPlatformAdapter`, and `BrowserFallbackAdapter`; expose JS `computePartialSha256FromBytes()` in `src/utils/hash.ts`.
- [ ] **Phase 2 — Extraction Engine:** Implement `src/services/paperExtractor.ts` (pre-flight OCR/readability gate, 5-stage two-column layout engine, HTML builder).
- [ ] **Phase 3 — Unit Tests:** Add `src/test/paperExtractor.test.ts` with synthetic single-column, two-column, hybrid Page 1, and rejection fixtures.
- [ ] **Phase 4 — Store & UI:** Wire `importResearchPaper` in `src/store/useRssStore.ts`, add the **Parse Research Paper (PDF)** card in `src/components/FeedManager.tsx`, and guard empty `article.url` in `src/components/ReaderView.tsx`.
- [ ] **Phase 5 — Manual QA:** Test on macOS (Tauri) and Android (Capacitor) with real arXiv two-column papers, single-column technical reports, and a scanned PDF.