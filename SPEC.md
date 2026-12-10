# Personal RSS Reader — Implemented Feature Specification

> **Scope & Accuracy:** This specification documents all features currently implemented in `/Users/mounil/Projects/rss-reader`, verified directly against the source code.
>
> The repository contains two architectures:
> 1. **Primary Application (`src/`, `src-tauri/`, `android/`):** **Personal RSS Reader (File-Based + Syncthing Edition)** — a serverless, local-first desktop (macOS/Tauri), mobile (Android/Capacitor), and browser application.
> 2. **Companion Backend & PWA (`server/`, `web/`):** A Go + SQLite REST backend and an IndexedDB-backed Progressive Web App.

---

## 1. Primary Application: File-Based + Syncthing Edition

### 1.1 Tech Stack & Build Targets

| Layer | Technology | Source / Config |
| --- | --- | --- |
| Frontend UI | React 18, TypeScript, Tailwind CSS, `lucide-react` | `package.json`, `src/` |
| State Store | Zustand (`useRssStore`) | `src/store/useRssStore.ts` |
| Desktop Runtime | Tauri v2 (`tauri-plugin-fs`, `tauri-plugin-http`, `tauri-plugin-dialog`, `tauri-plugin-log`) | `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json`, `src-tauri/src/lib.rs` |
| Mobile Runtime | Capacitor v6 (`@capacitor/app`, `@capacitor/core`, `@capacitor/filesystem`, `CapacitorHttp`) | `capacitor.config.ts`, `android/` |
| Feed & Article Parsing | `fast-xml-parser`, `@mozilla/readability`, `dompurify` | `src/services/fetcher.ts`, `src/utils/sanitize.ts` |
| PDF Engine | `pdfjs-dist` (`legacy/build/pdf.mjs` + Web Worker) | `src/components/PdfReaderView.tsx` |
| On-Device ML | `@huggingface/transformers` (`Xenova/bge-base-en-v1.5`, quantized `q8`) in Web Worker | `src/services/cluster.worker.ts`, `src/services/clusteringAlgorithm.ts` |
| Unit / UI Testing | Vitest, `@testing-library/react`, `jsdom` | `vitest.config.ts`, `src/test/` |

---

### 1.2 Multi-Platform Runtime & Storage Adapters (`src/platform/`)

Runtime detection (`detectRuntimeEnvironment()` in `src/platform/index.ts`) selects one of three `PlatformAdapter` implementations (`src/platform/adapter.ts`):

1. **`TauriPlatformAdapter` (`src/platform/tauriAdapter.ts`, `deviceId = 'mac'`, `isDesktop = true`):**
   - **Default Sync Root:** `~/Sync/rss-sync`, overridable via `localStorage` (`rss_sync_root`) or `setCustomSyncRoot()`.
   - **File & Network I/O:** Uses `@tauri-apps/plugin-fs` (`exists`, `readDir`, `readTextFile`, `writeTextFile`, `mkdir`, `remove`, `rename`, `stat`) and `@tauri-apps/plugin-http` (`tauriFetch`).
   - **Local App Data:** Uses `appDataDir()` for device-local files not synced via Syncthing (e.g., `embeddings.json`).
   - **Custom Rust Commands (`src-tauri/src/lib.rs`):**
     - `compute_partial_sha256(path)`: Hashes first `min(64 KB, size)` bytes + last `64 KB` bytes (when `size > 64 KB`) + 8-byte little-endian `u64` file size with SHA-256, returning the first 16 hex characters.
     - `allow_pdf_directory(dir)`: Creates `<syncRoot>/pdfs` if absent and registers it with Tauri's `assetProtocol` scope.
     - `import_pdf_file(src_path, dest_dir)`: Sanitizes filenames, resolves collisions (`stem-1.pdf`, etc.), copies via `.import-<ms>.tmp`, and atomically renames into `pdfs/`.
     - `getPdfStreamUrl()` converts local file paths using Tauri's `convertFileSrc()`.
   - **Native Dialogs (`@tauri-apps/plugin-dialog`):** Used for PDF selection (`importPdfToSyncFolder`) and OPML export/import (`exportTextFile` via `save()`, `pickTextFile` via `open()`).

2. **`CapacitorPlatformAdapter` (`src/platform/capacitorAdapter.ts`, `deviceId = 'android'`, `isDesktop = false`):**
   - **Default Sync Folder:** `Documents/rss-sync` via `@capacitor/filesystem` (`Directory.Documents`), overridable via `localStorage` (`rss_android_sync_folder`) or `setSyncFolder()`.
   - **Networking:** Uses `CapacitorHttp.get` (`responseType: 'text'`).
   - **Custom Android Native Plugins (`android/app/src/main/java/com/rssreader/app/`):**
     - `StoragePermissionPlugin`: `checkAllFilesAccess()` and `requestAllFilesAccess()` manage Android 11+ (`API >= 30`) `MANAGE_EXTERNAL_STORAGE` (`Environment.isExternalStorageManager()`) with `ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION` (and fallback to `ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION`).
     - `PdfBridgePlugin`:
       - `computePartialSha256`: Native `RandomAccessFile` partial SHA-256 matching Rust/JS.
       - `readPdfRange`: Reads arbitrary byte ranges (`MAX_RANGE_BYTES = 1 MiB` per native call, parsed safely from `Number` in `call.getData()`, with JS-side chunking in `1 MiB` slices for larger requests) and returns base64 data.
       - `importPdfToFolder`: Launches `ACTION_OPEN_DOCUMENT` (fallback `ACTION_GET_CONTENT`) filtered to PDFs, streams into `.import-<ms>.tmp`, and atomically renames (with stream-copy fallback across mounts) into `pdfs/`.
       - `shareFile`: Resolves a `FileProvider` `content://` URI (`<package>.fileprovider`) and launches Android's `ACTION_SEND` chooser with `FLAG_GRANT_READ_URI_PERMISSION`.
       - `pickTextFile`: Launches `ACTION_OPEN_DOCUMENT` (fallback `ACTION_GET_CONTENT`) filtered to OPML/XML/plain-text MIME types and returns `{ cancelled, name, content }` as UTF-8.
     - **Export & Share (`exportTextFile`):** When `options.share` is true, writes to `Directory.Cache` and invokes `PdfBridgePlugin.shareFile` (with Web Share `navigator.share` fallback); otherwise writes to `Directory.Documents`.
     - Includes JS/HTTP `Range` fallbacks (`fetch` against `Capacitor.convertFileSrc()`) and DOM `<input type="file">` fallbacks (`pickPdfFileViaDom` / `pickTextFileViaDom`) if native bridge methods are unavailable.

3. **`BrowserFallbackAdapter` (`src/platform/browserAdapter.ts`, default `deviceId = 'mac'`, `isDesktop = false`):**
   - Persists text files in `localStorage` (`rss_sync_vfs:` prefix) with an in-memory `Map` fallback, local app data in `rss_local_appdata:`, and imported binary PDFs in an in-memory `Map` served via `URL.createObjectURL` Blob URLs.
   - Imports PDFs and OPML/XML files via hidden DOM `<input type="file">`, and exports OPML via Web Share API (`navigator.share` when `options.share` is true and `navigator.canShare` supports files) or `<a download>` Blob download.

4. **Path Safety & Ignored File Filtering (`src/platform/adapter.ts`):**
   - `normalizeRelativePath()` rejects `.` and `..` traversal segments.
   - `isIgnoredPdfEntry()` / `isValidPdfFile()` ignore dotfiles, `.stfolder`, `.stignore`, `.syncthing.*.tmp`, `.sync-conflict-*`, non-`.pdf` files, and zero-byte files.

---

### 1.3 Syncthing Storage Layout & Conflict-Free State Engine

#### Synced Folder Structure (`<syncRoot>/`)
| Path | Format | Purpose |
| --- | --- | --- |
| `feeds.json` | JSON array of `Feed` | Subscribed feed metadata (`id`, `url`, `title`, `siteUrl`, `etag`, `lastModified`, `lastPolledAt`), saved atomically via `feeds.json.tmp` |
| `articles/<id>.json` | Immutable JSON (`Article`) | Full article record (`id`, `feedId`, `sourceName`, `guid`, `url`, `title`, `author`, `summary`, `contentHtml`, `wordCount`, `publishedAt`, `fetchedAt`) |
| `pdfs/**/*.pdf` | Binary PDF files | Synced PDF library scanned recursively |
| `state/<deviceId>.ndjson` | Append-only NDJSON (`StateEvent`) | Per-device state event log (`mac.ndjson`, `android.ndjson`) |
| `sessions/<deviceId>.ndjson` | Append-only NDJSON (`ReadingSessionEvent`) | Per-device active reading session log (`mac.ndjson`, `android.ndjson`) |
| `clusters.json` | JSON (`ClusterFile`) | Synced topic clusters generated by macOS desktop |
| `.stignore` | Syncthing ignore rules | Auto-created on startup (`*.tmp`, `state/*.tmp`, `sessions/*.tmp`, `embeddings.json`, `embeddings.*`, `.DS_Store`, `Thumbs.db`) |

#### Device-Local Storage (Not Synced)
- **Tauri `appDataDir/embeddings.json`** (or `localStorage` in browser fallback): Cached `Xenova/bge-base-en-v1.5` embedding vectors (`EmbeddingsCacheFile`).
- **`localStorage` keys:**
  - `pdf_index_cache_v1`: Cached PDF fingerprints (`id`, `title`, `addedAt`, `totalPages`) keyed by `relativePath|fileSize|mtimeMs`.
  - `rss_theme`: `'light' | 'dark'`.
  - `rss_mac_auto_clustering_enabled`: `'true' | 'false'`.
  - `rss_sync_root` / `rss_android_sync_folder`: Custom sync folder paths.
  - `rss_last_compacted_<deviceId>` & `rss_last_pruned_<deviceId>`: Maintenance timestamps.

#### CRDT-Style Last-Write-Wins (LWW) State Folding (`src/store/useRssStore.ts`, `src/services/stateManager.ts`)
- **Log Replay:** `loadStateFromDisk()` reads all `state/*.ndjson` files sorted alphabetically and folds every valid line via `foldStateEvent()`. `parseNdjsonLines()` ignores blank lines and malformed/partial trailing lines (e.g., mid-Syncthing write).
- **Per-Field LWW Timestamps:** Boolean flags (`isSaved`, `isArchived`, `isNotInterested`, `isDeleted`) resolve independently using `isSavedTs`, `isArchivedTs`, `isNotInterestedTs`, `isDeletedTs` (defaulting to `event.ts`).
- **Progress Resolution:**
  - **Articles:** `readPercentage` is monotonic (`Math.max(existing, incoming)`).
  - **PDFs:** `readPercentage` and `pdfPosition` (`{ page, yRatio, totalPages }`) use LWW (`readPercentageTs >= existing` and `pdfPositionTs >= existing`) so backward jumps and checkpoint restorations persist across devices.
- **Serialized Device Writes:** `enqueueDeviceStateWrite()` serializes appends and compactions per `deviceId`, and `loadStateFromDisk()` awaits any in-flight write queue before reading.
- **Log Compaction (`compactDeviceStateLog`):**
  - Compacts only the local device's `state/<deviceId>.ndjson` into 1 canonical line per `itemId` (preserving distinct per-field timestamps when they differ from `updatedAt`), writing to `.tmp` and atomically renaming.
  - Auto-triggers after append when lines exceed `COMPACT_MAX_LINES` (`500`), during startup maintenance when `COMPACT_INTERVAL_MS` (`7 days`) has elapsed, or manually in diagnostics.
- **Retention Pruning (`pruneExpiredArticles`):**
  - **macOS-only** (`deviceId === 'mac'`), throttled to at most once per `PRUNE_INTERVAL_MS` (`24 hours`) on startup or triggered manually.
  - Deletes `articles/<id>.json` files older than `ARTICLE_RETENTION_MS` (`90 days`) or marked `isDeleted: true`, **always preserving** items with `isSaved === true`.
- **Active Reading Sessions Log (`src/services/sessionManager.ts`):**
  - `loadSessionsFromDisk()` awaits pending local session writes, reads all `sessions/*.ndjson` files sorted alphabetically, safely skips malformed/partial trailing lines (`parseSessionNdjsonLines`), deduplicates by `ReadingSessionEvent.id`, and sorts by `ts` ascending.
  - `appendSessionEvent()` requires `durationSec >= MIN_SESSION_SEC` (`5s`), updates Zustand `sessions` optimistically, serializes writes per `deviceId` to `sessions/<deviceId>.ndjson`, and auto-compacts when lines exceed `SESSION_COMPACT_MAX_LINES` (`1000`).
  - `compactDeviceSessionLog()` / `compactSessionEvents()` rolls up local device entries per `(date, itemId)` pair (summing `durationSec`, taking `min(startPct)`, `max(endPct)`, and latest title/source/ts/id) via `.tmp` + atomic rename.
  - `deleteAllSessionLogs()` deletes all `sessions/*.ndjson` and `sessions/*.ndjson.tmp` files and clears store `sessions`.
- **Conflict Detection (`detectSyncConflicts`):** Scans root, `state/`, `sessions/`, `articles/`, and `pdfs/` for `*.sync-conflict-*` files.
- **Lifecycle Reload (`src/hooks/useAppLifecycle.ts`):** Reloads feeds, articles, PDFs, state logs, reading sessions, and clusters from disk on window `focus`, `visibilitychange` (`visible`), and Capacitor `appStateChange` (`isActive`). Also binds the Android hardware back button (`backButton`) to navigate out of readers/tabs before exiting. `syncRemoteStateFromDisk()` also merges newer remote state from disk into the store via `mergeArticleStates()`.

---

### 1.4 Feed Polling, Full-Text Extraction, Standalone URL Saving & OPML

Implemented in `src/services/fetcher.ts`, `src/services/articleSaver.ts`, `src/services/opml.ts`, and `src/utils/hash.ts`:

- **Supported Feed Formats (`parseFeedXml`):**
  - **RSS 2.0** (`<rss><channel><item>...`, including `content:encoded`, `dc:creator`, `dc:date`, `pubDate`).
  - **Atom** (`<feed>` and `<atom:feed>`, including `alternate`/`self` `<link>`, `<author><name>`, `<content>`, `<summary>`, `<published>`, `<updated>`).
  - **RSS 1.0 / RDF** (`<rdf:RDF>` / `<RDF>`).
  - **JSON Feed** (`https://jsonfeed.org/version/...`, supporting `items`, `content_html`, `content_text`, `summary`, `authors`/`author`, `date_published`/`date_modified`).
- **Deterministic Conflict-Free IDs (`src/utils/hash.ts`):**
  - `Feed.id`: `SHA-256(normalizeFeedUrl(url))[:16]`.
  - `Article.id`: `SHA-256(feedId + ":" + (guid || url))[:16]`.
  - Uses Web Crypto `crypto.subtle.digest` with a pure-JS SHA-256 fallback for non-secure contexts.
- **Conditional Polling & Concurrency (`pollFeed`, `refreshAllFeeds`):**
  - Sends `If-None-Match` (`etag`) and `If-Modified-Since` (`lastModified`); handles `304 Not Modified`.
  - Polls feeds with `FEED_CONCURRENCY = 3` and per-feed article extraction with `FULL_TEXT_CONCURRENCY = 3`.
  - Startup refresh skips feeds polled within `STALE_FEED_THRESHOLD_MS` (`20 minutes`); manual refresh (`force: true`) polls all feeds.
  - Skips articles already present on disk or tombstoned (`isDeleted: true`), while re-subscribing to a previously removed feed ignores prior `isDeleted` tombstones for that `feedId` and emits `isDeleted: false` restore events.
- **Full-Text Readability Extraction (`extractFullTextWithReadability`):**
  - When feed content plaintext is shorter than `FULL_TEXT_MIN_CHARS` (`400` chars) and the article URL is HTTP/HTTPS, fetches the page (12s timeout) and extracts full article HTML, excerpt, and byline via `@mozilla/readability` (with `<base href>` injection for relative links/images).
  - Summarizes plaintext to `500` characters (`truncateSummary`), computes and stores `wordCount` (`countWords(contentHtml || summary)`), and normalizes authors (`normalizeAuthor` strips email wrappers like `Jane Doe <jane@example.com>` or `noreply@... (Jane Doe)` and drops email-only strings).
- **Save Standalone Web Article URL (`saveArticleUrl` in `src/services/articleSaver.ts`):**
  - Normalizes URL, assigns `feedId: "manual"` and `sourceName` (`Readability.siteName` or hostname), fetches HTML, extracts readable content (falling back to `<title>`/`<h1>` + stripped text), computes `wordCount`, sets `publishedAt = fetchedAt` so manual links sort to the top, writes `articles/<id>.json`, and appends `isSaved: true, isDeleted: false`.
  - Re-saving an already-stored URL marks it `isSaved: true, isDeleted: false` without re-fetching.
- **OPML Import, Export & Share (`src/services/opml.ts`, `src/services/fetcher.ts`, `src/components/OpmlImportModal.tsx`):**
  - `serializeFeedsToOpml(feeds)`: Generates sorted OPML 2.0 XML with strict XML escaping (`escapeXml`) and safe HTTP/HTTPS `htmlUrl` attributes; exported via `adapter.exportTextFile()` (save dialog on Tauri, `Documents` or Android share sheet on Capacitor, Blob download or Web Share on browser).
  - `parseOpml(xmlContent, existingFeedIds)`: Validates XML via `XMLValidator.validate`, traverses nested `<outline>` folder trees (`folder` joined with `' / '`), filters to explicit `http:`/`https:` `xmlUrl`s, normalizes URLs, computes deterministic `Feed.id`, deduplicates, marks `alreadySubscribed`, counts `skippedCount`, and throws `OpmlParseError` on empty/malformed/missing `<opml><body>`.
  - `importSelectedFeeds(adapter, selected)` (exposed on `useRssStore` as well): Atomically appends selected new feeds to `feeds.json` (`saveFeedsToDisk` via `feeds.json.tmp`), polls them concurrently (`FEED_CONCURRENCY = 3`), updates feed metadata (`title`, `siteUrl`, `etag`, `lastModified`, `lastPolledAt`), restores prior `isDeleted` tombstones for re-subscribed feeds, upserts existing on-disk and new articles, and triggers macOS clustering.
  - `OpmlImportModal`: Interactive checklist grouped by OPML folder (`Uncategorized` last), searchable by title/URL/folder, with `Select All New` / `Deselect All`, `Subscribed` badges, inline error banners, and `Escape` to close.
- **Clearing & Unsubscribing (`deleteFeedInboxArticles`, `unsubscribeFeed`, `deleteAllArticlesAndFiles`):**
  - `deleteFeedInboxArticles(feedId)`: Tombstones (`isDeleted: true`) inbox articles for a feed, deletes unsaved `articles/<id>.json` files, removes cleared IDs from `clusters.json` and `embeddings.json`, and **preserves `isSaved: true` items in Saved only**.
  - `unsubscribeFeed(feedId)`: Removes feed from `feeds.json` and clears all feed articles (including archived), preserving Saved items.
  - `deleteAllArticlesAndFiles(adapter, { includeSessions })`: Deletes all unsaved `articles/*.json` and `pdfs/*`, resets `clusters.json` and `embeddings.json`, and tombstones items while preserving Saved articles and Saved PDFs (`isSaved: true`). Reading history (`sessions/*.ndjson`) is preserved by default and only deleted when `includeSessions: true` is opted into.

---

### 1.5 PDF Library Indexing & Reader (`src/services/pdfIndexer.ts`, `src/components/PdfReaderView.tsx`, `src/hooks/usePdfReadTracker.ts`)

- **PDF Discovery & Fingerprinting (`indexPdfFiles`):**
  - Recursively enumerates `pdfs/` via `adapter.listPdfFiles()`.
  - Computes partial SHA-256 IDs (`computePartialSha256`) so reading progress and triage flags survive file renames and subdirectory moves.
  - Caches fingerprints, derived titles (`derivePdfTitle`), `addedAt` insertion timestamps, and `totalPages` in `localStorage` (`pdf_index_cache_v1`), only hashing new or modified files.
  - Sorts PDFs newest-first by `addedAt ?? mtimeMs`.
- **PDF Import (`FeedManager` + `PlatformAdapter.importPdfToSyncFolder`):**
  - Copies user-selected PDFs into `<syncRoot>/pdfs/` with unique filenames, indexes immediately, and clears `isDeleted` if re-importing a previously deleted PDF fingerprint.
- **Virtualized PDF Reader (`PdfReaderView.tsx`, lazy-loaded via `React.lazy`):**
  - **Streaming & Range Transport:** Uses `PDFDataRangeTransport` (`64 KB` chunks, `disableAutoFetch: true`, `disableStream: true`) backed by `adapter.readPdfRange` on Android, or `getPdfStreamUrl` streaming on Tauri/Browser.
  - **DOM & Canvas Virtualization:** Uses a single `IntersectionObserver` (`rootMargin: '120% 0px'`) to render only visible pages plus ±1 neighbor. On page unmount/scroll-away, cancels active `RenderTask`, calls `page.cleanup()`, and sets `canvas.width = 0; canvas.height = 0` to release GPU memory.
  - **Zoom, Layout Anchoring & Navigation:** Supports `Fit Width` (tracked via `ResizeObserver` and resize/orientation listeners) and zoom presets (`50%`, `75%`, `100%`, `125%`, `150%`, `175%`, `200%`, `250%`), Zoom In/Out buttons, Previous/Next page buttons, direct numeric page jump form, and keyboard shortcuts (`ArrowLeft`, `ArrowRight`, `Escape`). Synchronously preserves `(page, yRatio)` across width/orientation/zoom changes and async page dimension updates (`useLayoutEffect`), cancelling re-anchoring on manual wheel/pointer/touch input.
  - **Progress Tracking, Remote Sync & Checkpoint Restoration (`usePdfReadTracker`):**
    - 1000ms throttled scroll listener measures the topmost page in the top 20% viewport band (`measurePdfViewportPosition`), recording `PdfPosition { page, yRatio, totalPages }` and `readPercentage` (`round(((page - 1 + yRatio) / totalPages) * 100)`), reaching `100%` at the bottom of the final page.
    - Flushes on `visibilitychange` (`hidden`), Capacitor `appStateChange` (`!isActive`), explicit page jumps, Back button, and unmount (only when the user scrolled or jumped locally so saved remote checkpoints are not overwritten).
    - Syncs remote state on open (`syncRemoteStateFromDisk`), updates the checkpoint prompt if a newer remote `pdfPositionTs` arrives while open (`syncExternalPosition`), opens at page 1, and displays a dismissible floating `"Previous checkpoint (p. X · Y%)"` button and `"Back to top"` control via `ReaderScrollControls`.
    - Tracks active reading time via `useActiveReadingTimer` (`60s` idle timeout, also triggered on page/zoom transitions).
    - Considered "Read" at `readPercentage >= 95%`.

---

### 1.6 On-Device Semantic Topic Clustering & TF-IDF Labeling

Implemented in `src/services/clusteringAlgorithm.ts`, `src/services/clusterManager.ts`, and `src/services/cluster.worker.ts`:

- **macOS Desktop Execution (`isMacClusteringSupported`):** Runs exclusively when `deviceId === 'mac' && isDesktop === true` inside an ES module Web Worker (`cluster.worker.ts`), queued serially so concurrent refreshes coalesce.
- **Embedding Model & Cache:**
  - Uses `@huggingface/transformers` with `Xenova/bge-base-en-v1.5` (`dtype: 'q8'`, `pooling: 'cls'`, `normalize: true`, batch size `16`), leveraging browser/WebView cache (`env.useBrowserCache = true`).
  - Input text (`buildClusteringInputText`): `title + "\n" + summary` (falling back to stripped `contentHtml` if summary `< 120` chars), truncated to `1500` chars.
  - Incrementally caches vectors in `appDataDir/embeddings.json` and prunes vectors for deleted articles.
- **Article Eligibility (`selectArticlesForClustering`):**
  - Excludes PDFs, archived, not-interested, deleted, and read (`>= 90%`) articles.
  - Prefers articles from the last `14 days` (`CLUSTER_WINDOW_MS`, max `300` articles); if fewer than `50` (`CLUSTER_FALLBACK_MIN_ARTICLES`) match, widens to all unread eligible articles.
- **Mean-Centered UPGMA Clustering (`clusterArticlesUpgma`):**
  - Applies dampened batch mean-centering (`alpha = 0.85` when `N >= 8`) to mitigate embedding anisotropy, then L2-normalizes.
  - Runs Lance-Williams UPGMA (average linkage) agglomerative hierarchical clustering over pairwise cosine distances, stopping when minimum inter-cluster distance exceeds `CLUSTER_DISTANCE_THRESHOLD = 0.5`.
  - Retains clusters with `>= 2` members and picks the cluster medoid (highest average intra-cluster cosine similarity).
- **Topic Labeling (`c-TF-IDF` & `resolveArticleTopics`):**
  - Extracts unigrams and contiguous phrasal bigrams (filtering boilerplate/stopwords and short tokens while preserving acronyms and `go`, `c#`, `ai`, `ml`, `db`) weighted by title (`3x`) vs summary (`1x`), scored via class-based TF-IDF boosted by intra-cluster coverage.
  - Produces concise cluster labels (`Primary · Secondary` or dominant bigram) and up to 4 keywords, with duplicate-label disambiguation and medoid-title fallback.
  - `resolveArticleTopics()` provides topic pills for **all** articles (clustered articles use their cluster label; singletons, archived, and read articles receive deterministic per-article TF-IDF keyphrase topics).
- **Controls:**
  - Auto-clustering toggle (`rss_mac_auto_clustering_enabled`, default `true`) in Feeds tab.
  - `Start Clustering` and `Stop Clustering` (terminates active Web Worker via `stopMacClustering()`) in both Clustered Inbox and Feeds tab.
  - Synced `clusters.json` lets Android render clustered Inbox sections and topic filters without local ML inference.

---

### 1.7 User Interface, Navigation, Filtering, Reader View & Reading Dashboard

- **Navigation Tabs (`src/App.tsx`):**
  - **Inbox:** All items where `!isArchived && !isNotInterested && !isDeleted`, switchable between **Chronological** and **Clustered** modes.
  - **In Progress:** Unarchived/non-dismissed/non-deleted items with `0 < readPercentage < 90` (articles) or `0 < readPercentage < 95` (PDFs), sorted by `updatedAt` descending. Article cards display an estimated `<M> min left` badge alongside progress percentage.
  - **Saved:** All items with `isSaved === true` (regardless of archive/read/inbox-deletion status), sorted by `max(sortTs, isSavedTs)` descending.
  - **Archived:** Items with `isArchived && !isDeleted`.
  - **Dashboard:** Reading analytics and history view (`DashboardView`).
  - **Feeds:** Feed subscription form (+ quick-add sample feeds `arpitbhayani.me/rss.xml` and `tdd.cat/rss.xml`), Save Article URL form, Import PDF button, Subscribed Feeds list (article count, inbox count, last polled, `Clear Inbox` with confirmation, Unsubscribe) with **OPML Export / Share / Import** actions (`Export OPML`, `Share OPML` on Capacitor or Web Share-capable browsers, `Import OPML`), macOS Topic Clustering controls, `Delete All Articles & Files` (keeping Saved, with opt-in `"Also reset reading history (sessions/*.ndjson)"` checkbox), Syncthing folder path configuration, Android `Grant Storage Access` banner, and collapsible **Folder Roundtrip Diagnostics** (roundtrip FS test, state & session log line counts, sync conflict count, `Compact State Log`, `Compact Session Log`, macOS `Prune Expired (>90d)`).
  - Exiting `ReaderView` or `PdfReaderView` resets document scroll to the top (`scrollWindowToTop()`).
- **Multi-Dimensional Filtering (`src/components/FilterBar.tsx`):**
  - Content type toggle: `All` | `Articles` | `PDFs`.
  - Multi-select **Source** dropdown (feeds, `Saved Links`, `PDFs`) with per-view counts.
  - Multi-select searchable **Author** dropdown.
  - Multi-select searchable **Topic** dropdown.
  - Removable active filter chips and `Clear all`; clicking source, author, or topic pills on article cards (or the topic pill inside `ReaderView`) filters the active view.
  - Selecting a single subscribed feed in Inbox reveals a two-step `Delete <Feed> Inbox (N)` button.
- **Article Reader (`src/components/ReaderView.tsx`):**
  - Sanitizes HTML via `DOMPurify` (`sanitizeArticleHtml` in `src/utils/sanitize.ts`): strips `script`, `style`, `iframe`, `object`, `embed`, `form`, `input` and inline event/style attributes; enforces `target="_blank" rel="noopener noreferrer"` on external links and `loading="lazy" referrerpolicy="no-referrer"` on images.
  - `65ch` prose column (`reader-prose`), estimated reading time (`WORDS_PER_MINUTE = 220` via `countWords` / cached `Article.wordCount`) plus `<M> min left` when partially read, clickable topic pill, sticky header with 60fps DOM-updated progress bar, `1000ms` throttled `useReadTracker`, active reading timer (`useActiveReadingTimer`), and `Escape` key to close.
  - Non-intrusive scroll restoration (`useRestoreScroll` + `ReaderScrollControls`): opens at top and offers a dismissible `"Previous checkpoint (X%)"` button (handling async image reflow for `1.5s` via `ResizeObserver` and aborting on user wheel/pointer/key input) plus `"Back to top"` once scrolled past `200px`.
  - Fixed bottom triage bar (`Save`, `Archive`, `Not Interested` / `Hide`, and `Open Original` link).
- **Active Reading Time Tracking (`src/hooks/useActiveReadingTimer.ts`):**
  - Used in both `ReaderView` and `PdfReaderView` to record `ReadingSessionEvent` slices into `sessions/<deviceId>.ndjson`.
  - Ticks once per second only when `document.visibilityState === 'visible'`, the window has focus on desktop (`isDesktop`), Capacitor `appStateChange` is active, and recent user engagement occurred within `idleTimeoutMs` (`ARTICLE_IDLE_TIMEOUT_MS = 45_000`, `PDF_IDLE_TIMEOUT_MS = 60_000`).
  - Engagement signals (`1000ms` throttled `markActivity`): scroll > `10px`, pointer/touch/wheel events, reading keys (`Space`, `ArrowUp`/`ArrowDown`/`ArrowLeft`/`ArrowRight`, `PageUp`/`PageDown`), and external `activitySignal` (PDF page/zoom changes).
  - Flushes checkpoints every `60s` (`CHECKPOINT_INTERVAL_SEC`) and on desktop blur, `visibilitychange` (`hidden`), Capacitor backgrounding, Back navigation, or unmount, discarding slices shorter than `MIN_SESSION_SEC` (`5s`).
- **Reading Dashboard (`src/components/DashboardView.tsx`, `src/services/dashboardMetrics.ts`):**
  - **KPI Strip:** Displays `Time Read (Month)`, `Completed` (`Articles` / `PDFs`, `>= 90%` for articles, `>= 95%` for PDFs), `Active Days` (`/ daysInMonth`), and `Current Streak` (consecutive reading days ending today or yesterday).
  - **Monthly Calendar Heatmap & Day Detail Split Panel:** Mon–Sun calendar grid with month navigation (`Previous month`, `Today`, `Next month` capped at current month), 5-level amber intensity buckets (`0`, `<15m`, `15–44m`, `45–89m`, `90m+`), emerald completion dots, and a bounded scrollable Day Detail list showing per-item duration, session progress range (`startPct% -> endPct%`), current progress bar, `Pruned` badge for items removed from disk, and click-to-open for locally available items.
  - **Reading Progress List:** Bounded scrollable list of all tracked articles and PDFs (including pruned items retained in session history) with status filter (`All` | `In Progress` | `Completed`), type filter (`All` | `Articles` | `PDFs`), search by title/source, cumulative time read, relative last-read time, progress bar, and click-to-open.
- **Theming:** Light/Dark mode persisted in `localStorage` (`rss_theme`) with `prefers-color-scheme: dark` default.

---

## 2. Companion Backend & PWA (`server/` & `web/`)

The repository also includes a client-server architecture consisting of a Go backend (`server/`) and a Vite PWA frontend (`web/`).

### 2.1 Go Backend (`server/`)

- **Entrypoint & Config (`server/cmd/server/main.go`):**
  - Requires `RSS_API_TOKEN`; optional `PORT` (`8080`), `DB_PATH` (`./data/rss.db`), `PWA_ORIGIN`, and `POLL_INTERVAL` (`20m`).
  - Structured JSON logging (`log/slog`) and graceful `SIGINT`/`SIGTERM` shutdown.
- **Database (`server/internal/db/`):**
  - Pure-Go SQLite (`modernc.org/sqlite`, `MaxOpenConns(1)`, WAL mode, `synchronous = NORMAL`, `foreign_keys = ON`, `busy_timeout = 5000`, `_txlock = immediate`).
  - Tables: `feeds`, `clusters`, `articles` (with `embedding` BLOB and `cluster_id` FK), and `article_states`.
- **REST API & Middleware (`server/internal/api/`):**
  - `GET /healthz` (unauthenticated health check).
  - `/api/*` protected by constant-time `BearerAuth` (`Authorization: Bearer <token>`) and `CORS(PWA_ORIGIN)`:
    - `GET /api/feeds`: Lists subscribed feeds ordered by `created_at DESC, title ASC`.
    - `POST /api/feeds`: Validates URL, fetches & parses feed immediately via `SubscribeAndFetch`, returns `201 Created` (`409` on duplicate, `400` on invalid/SSRF-blocked URL, `502` on upstream fetch failure).
    - `DELETE /api/feeds/{id}`: Cascades deletion of feed, articles, and states (`204 No Content`).
    - `POST /api/feeds/refresh`: Triggers non-blocking background `PollAll` (`202 Accepted` with `{ status, started }`).
    - `GET /api/articles?since=<epochMs>&limit=<1..500>`: Incremental cursor pagination (`fetched_at > since`, default `limit=100`, max `500`).
- **Feed Poller & SSRF Protection (`server/internal/poller/`):**
  - `NewSSRFProtectedClient`: Disables HTTP proxy (`Proxy: nil`), resolves DNS via `ValidateHostIPs`, rejects `localhost`/`.localhost`, loopback, private, link-local, multicast, unspecified, non-global-unicast, CGNAT (`100.64.0.0/10`), benchmarking (`198.18.0.0/15`), TEST-NET, and reserved IP ranges, and enforces redirect scheme (`http`/`https`, max 10 redirects).
  - Parses RSS/Atom/JSON feeds with `gofeed` (`10 MiB` limit), sends `ETag`/`If-Modified-Since`, extracts full text with `go-readability` (`5 MiB` limit) when stripped content is `< 400` runes, and runs `5` concurrent poll workers.
  - Background `runPruner` runs every `24 hours` to delete articles with `published_at < now - 90 days` unless `article_states.is_saved = 1`.
- **Not Wired in `server/`:** Although `clusters` and `article_states` tables exist in the SQLite migration schema, no `/api/sync`, `/api/clusters`, or Go-side clustering endpoints are implemented in `server/internal/api/handlers.go`.

### 2.2 PWA Frontend (`web/`)

- **Offline Caching & PWA (`web/vite.config.ts`):**
  - Configured with `vite-plugin-pwa` (`registerType: 'autoUpdate'`), precaching static assets, `NetworkOnly` for `/api/*`, and `CacheFirst` (`article-images`, max 200 entries, 7 days) for cross-origin images.
- **IndexedDB Storage (`web/src/db/schema.ts`):**
  - Dexie database `PersonalRssDb` with tables `feeds`, `articles`, `articleStates` (includes `syncPending: 0 | 1`), `clusters`, and `syncMeta` (`article_cursor`, `sync_cursor`).
- **Implemented Features (`web/src/`):**
  - **Server Settings (`SettingsModal.tsx`):** Configures `VITE_API_BASE_URL` / `localStorage` (`rss_api_base_url`, `rss_api_token`) and tests connectivity via `/healthz` and `/api/feeds`.
  - **Incremental Hydration (`services/hydration.ts`):** Syncs feed list (pruning locally removed feeds) and paginates `GET /api/articles?since=...` using `article_cursor` on startup, online reconnect, visibility change, and manual refresh.
  - **UI & Reader (`App.tsx`, `FeedManager.tsx`, `ArticleList.tsx`, `ReaderView.tsx`):**
    - `Inbox`, `Saved`, `Archived`, and `Feeds` tabs with online/offline status badge and light/dark theme toggle.
    - Feed subscribe, background refresh trigger, and unsubscribe (`FeedManager`).
    - DOMPurify-sanitized `ReaderView` with sticky progress bar, floating bottom triage bar, `1000ms` throttled `useReadTracker`, and `useArticleActions` writing `syncPending: 1` updates to IndexedDB.
- **Not Wired in `web/`:** State push (`POST /api/sync` consuming `syncPending`), `In Progress` tab, PDF support, `FilterBar`, and topic clustering UI are not implemented in `web/src/`.
