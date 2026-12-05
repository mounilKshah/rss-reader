This plan layers PDF reading and progress sync directly onto your existing Milestone 3 P2P (Syncthing + device-sharded NDJSON) architecture without breaking existing article logs or requiring a schema migration.

---

## Phase 1: Backward-Compatible State & Data Models

Extend your state schema so existing `state/mac.ndjson` and `state/android.ndjson` lines continue parsing without a migration script.

### 1.1 TypeScript Models (`src/types/reading.ts`)

```ts
export type ItemType = 'article' | 'pdf';

export interface PdfPosition {
  page: number;       // 1-indexed
  yRatio: number;     // 0.0–1.0 vertical offset within the page
  totalPages: number;
}

export interface PdfDocument {
  id: string;         // Partial SHA-256 fingerprint (survives renames)
  fileName: string;
  title: string;      // Filename without extension (or PDF metadata title)
  filePath: string;   // Relative to syncRoot, e.g. "pdfs/ddia.pdf"
  fileSize: number;
  mtimeMs: number;
}

export interface ReadingState {
  itemId: string;     // Maps from legacy `articleId` if absent
  itemType: ItemType; // Defaults to 'article' if absent
  feedId?: string;    // Present for articles; 'pdf' for PDFs
  readPercentage: number;
  pdfPosition?: PdfPosition;
  isSaved: boolean;
  isArchived: boolean;
  isNotInterested: boolean;
  updatedAt: number;
}

```

### 1.2 Update the NDJSON Folder / Merger (`src/sync/stateFolder.ts`)

Modify your existing line parser and LWW merge logic:

1. **Parse backward-compatibly:** Normalize incoming lines as `itemId = line.itemId ?? line.articleId` and `itemType = line.itemType ?? 'article'`.
2. **Split conflict resolution by `itemType`:**
* **`article`:** Keep your existing `MAX(readPercentage)` + LWW (`updatedAt`) for booleans.
* **`pdf`:** Use **pure LWW (`updatedAt`)** for both `pdfPosition` and `readPercentage`. Readers routinely jump ahead to an appendix/bibliography and return to their chapter—`MAX()` would lock you at the end of the book.


3. **Compaction:** No structural change; your existing periodic NDJSON compactor will automatically emit the unified format.

---

## Phase 2: `PlatformAdapter` Extensions (Tauri v2 & Capacitor)

Add four methods to your `PlatformAdapter` interface. **Never** pass PDFs through `Filesystem.readFile()` (Base64 over the JS bridge will OOM Android WebView on 30 MB+ files).

```ts
export interface PdfFileEntry {
  fileName: string;
  relativePath: string; // e.g., "pdfs/book.pdf"
  absoluteUri: string;  // Native path (Tauri) or file:// URI (Capacitor)
  fileSize: number;
  mtimeMs: number;
}

// Add to PlatformAdapter:
listPdfFiles(): Promise<PdfFileEntry[]>;
computePartialSha256(absoluteUri: string, fileSize: number): Promise<string>;
getPdfStreamUrl(absoluteUri: string): string;
importPdfToSyncFolder(): Promise<PdfFileEntry | null>;

```

### 2.1 Scanning `pdfs/` (Both Platforms)

* Scan `<syncRoot>/pdfs/` recursively (or flat).
* **Strictly filter out Syncthing artifacts:** ignore any entry matching `/^\.syncthing\..*\.tmp$/`, `*.sync-conflict-*`, `.stfolder`, `.stignore`, or files not ending in `.pdf` (case-insensitive) or with `fileSize === 0`.

### 2.2 Partial SHA-256 Fingerprinting (`first 64KB + last 64KB + fileSize`)

Computing this natively avoids loading multi-hundred-MB PDFs into WebView RAM:

* **Tauri v2 (Rust command in `src-tauri/src/lib.rs`):**
```rust
use sha2::{Digest, Sha256};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};

#[tauri::command]
fn compute_partial_sha256(path: String) -> Result<String, String> {
    let mut file = File::open(&path).map_err(|e| e.to_string())?;
    let size = file.metadata().map_err(|e| e.to_string())?.len();
    let mut hasher = Sha256::new();

    let chunk = 65_536u64.min(size) as usize;
    let mut buf = vec![0u8; chunk];
    file.read_exact(&mut buf).map_err(|e| e.to_string())?;
    hasher.update(&buf);

    if size > 65_536 {
        file.seek(SeekFrom::End(-(chunk as i64))).map_err(|e| e.to_string())?;
        file.read_exact(&mut buf).map_err(|e| e.to_string())?;
        hasher.update(&buf);
    }

    hasher.update(size.to_le_bytes());
    Ok(hex::encode(hasher.finalize())[..16].to_string())
}

```


* **Capacitor (Android):**
* **Zero-Java option:** Use `fetch(Capacitor.convertFileSrc(uri), { headers: { Range: 'bytes=0-65535' } })` (and a second `Range` fetch for the last 64 KB) + `crypto.subtle.digest('SHA-256', ...)`.
* **Fallback (if WebView rejects `Range` on your Android version):** Add a 25-line Capacitor plugin method in Kotlin using `java.io.RandomAccessFile` + `MessageDigest.getInstance("SHA-256")`—builds cleanly via Gradle CLI without Android Studio.



### 2.3 Native Streaming URLs

* **Tauri v2:**
* Enable `assetProtocol` in `tauri.conf.json` (`"assetProtocol": { "enable": true }`).
* Dynamically allow the user's Syncthing `pdfs/` directory in Rust on startup (`app.asset_protocol_scope().allow_directory(&pdfs_dir, true)`).
* Return `convertFileSrc(absolutePath)` from `@tauri-apps/api/core`.


* **Capacitor (Android):**
* Return `Capacitor.convertFileSrc(fileUri)` from `@capacitor/core`.



---

## Phase 3: Local PDF Indexer & Metadata Cache (`src/services/pdfIndexer.ts`)

Avoid re-hashing every PDF on every app launch:

1. Maintain a **device-local** cache in `localStorage` (key: `pdf_index_cache_v1`, never inside the Syncthing folder) mapping `${relativePath}|${fileSize}|${mtimeMs}` → `{ id, title, totalPages? }`.
2. On app startup and when Syncthing updates the folder:
* Call `adapter.listPdfFiles()`.
* For cache hits, reuse the cached `id` immediately.
* For new/modified files, call `adapter.computePartialSha256(...)`, derive a clean fallback `title` from `fileName` (strip `.pdf`, replace `-`/`_` with spaces), and update the local cache.


3. Expose the resulting `PdfDocument[]` in your existing Zustand/React store alongside `articles`.

---

## Phase 4: Virtualized `PdfReaderView` (`pdfjs-dist`)

### 4.1 Setup & Offline Worker

1. Install `pdfjs-dist`.
2. Configure the local worker once at module load so rendering works 100% offline:
```ts
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

```


3. Load the document via byte-range streaming:
```ts
const loadingTask = pdfjsLib.getDocument({
  url: adapter.getPdfStreamUrl(pdf.filePath),
  disableAutoFetch: true,
  disableStream: false,
});

```



### 4.2 Canvas Virtualization (Critical for Android RAM)

Rendering all pages of a 300-page book will crash Android WebView. Virtualize the page list:

1. **Placeholder Sizing:** On document load, fetch `page 1`'s viewport aspect ratio (`width / height`) and use it as the default height for all `N` page wrapper `<div>`s (`data-page={i}`). Update individual page heights only when a page's actual aspect ratio differs (e.g., landscape diagrams).
2. **Sliding Render Window:** Attach a single `IntersectionObserver` (`rootMargin: '120% 0px'`) to all page wrappers:
* Maintain `activePages: Set<number>` containing visible pages plus `±1` neighbor.
* Only mount/render `<canvas>` for pages in `activePages`.
* When a page exits `activePages`, cancel any in-flight `renderTask.cancel()` and explicitly release GPU backing memory before unmounting (`canvas.width = 0; canvas.height = 0;`).


3. **Pixel Ratio Cap:** Compute render scale as `const dpr = Math.min(window.devicePixelRatio || 1, 2);` so 3x–4x Android OLED displays don't allocate 16x texture buffers.
4. **Zoom Controls:** Support discrete zoom steps (`Fit Width`, `100%`, `125%`, `150%`) that recompute wrapper heights and trigger re-render only for `activePages`.

### 4.3 Progress Tracking & Position Restoration

* **Tracking (`usePdfReadTracker`):**
* On throttled `scroll` (`1000ms`, `{ passive: true }`), find the page wrapper intersecting the top 20% of the viewport.
* Compute `yRatio = clamp((viewportTop - pageRect.top) / pageRect.height, 0, 1)`.
* Compute `readPercentage = Math.round(((page - 1 + yRatio) / totalPages) * 100)`.
* Append `{ itemId: pdf.id, itemType: 'pdf', readPercentage, pdfPosition: { page, yRatio, totalPages }, ... }` to `state/<deviceId>.ndjson`.
* Flush immediately on `visibilitychange` (Tauri) and `appStateChange` (Capacitor), plus on unmount.


* **Restoration:**
* Unlike HTML articles with unpredictable image reflow, PDF page heights are deterministic once `page 1` loads.
* On initial load, if `state?.pdfPosition` exists, scroll directly to `pageWrapper.offsetTop + yRatio * pageWrapper.offsetHeight` inside `requestAnimationFrame` before attaching the scroll tracker. (Enable on Tauri desktop immediately; optional on Android since it's deterministic.)


* **Reader Controls:** Add a compact floating bar with `Page X / Y` jump input, zoom toggle, and the same `Save` / `Archive` / `Not Interested` buttons used by `ReaderView`.

---

## Phase 5: UI Integration

1. **Unified Lists (`Inbox`, `In Progress`, `Saved`, `Archived`):**
* Merge `articles` and `pdfs` into a unified `FeedItem` discriminated union (`type: 'article' | 'pdf'`).
* Because both share `ReadingState`, partially read PDFs (`readPercentage > 0 && readPercentage < 95`) automatically appear in **In Progress** sorted by `updatedAt DESC`.
* Render a subtle `PDF` badge and `p. 42 / 310` progress indicator on PDF cards.


2. **FilterBar Extension:**
* Add a quick `Type` segmented toggle (`All | Articles | PDFs`) alongside your existing Source and Author filters.


3. **Import Entry Point:**
* In **Feeds Manager** (next to Subscribe Feed and Save Article URL), add an **"Import PDF"** button that copies a chosen `.pdf` into `<syncRoot>/pdfs/` and immediately triggers `pdfIndexer`. Users can also drop files directly into `pdfs/` via Finder or Android Files.


4. **Clustering Boundary:**
* Keep PDFs excluded from Milestone 4's clustering pipeline for now (full books dilute topic vectors); revisit only if you want first-page abstracts clustered later.



---

## Phase 6: Verification Checklist

* **Rename Resilience:** Read a PDF to page 15 on Mac, wait for Syncthing, rename the `.pdf` in Finder, open on Android → verify it still opens at page 15.
* **Jump-Back Conflict Test:** Read page 40 on Mac, jump to page 200 (references), jump back to page 42, close app → verify Android syncs to page 42 (pure LWW, not `MAX`).
* **Large File Memory Test:** Open a 50–100 MB PDF on Android, rapidly scroll 100 pages → verify no WebView crash and memory stabilizes as off-screen canvases clear.
* **Mid-Sync Safety:** Drop a large PDF into `pdfs/` on Mac while Android app is open → verify Android ignores `.syncthing.*.tmp` and surfaces the PDF only once transfer completes.
* **Offline Launch:** Disable Wi-Fi on Android, cold-start app → verify `pdf.worker.min.mjs` loads from local bundle and PDF renders cleanly.