# Technical Specification: Personal RSS Reader (File-Based + Syncthing Edition, v1)

**Scope:** Single-user, zero-server, zero-database RSS/Substack reader and read-it-later app for macOS and Android. Uses local flat files synchronized peer-to-peer via Syncthing, with macOS-side article clustering.

**Non-Goals:** Remote servers, SQL/NoSQL databases, multi-tenancy, authentication, Bionic reading, TTS/Podcast mode.

## 1. System Architecture & Tech Stack

The application eliminates both the remote server and database by treating a **Syncthing-managed directory** as the shared storage layer. To bypass browser CORS restrictions and sandboxed filesystem limits, the same React + TypeScript codebase is wrapped in **Tauri (macOS)** and **Capacitor (Android)**.

```text
                [RSS Feeds & Web Articles]
                  ▲                ▲
  (Tauri HTTP)    │                │  (CapacitorHttp)
┌─────────────────┴──────┐  ┌──────┴──────────────────┐
│  macOS App (Tauri v2)  │  │ Android App (Capacitor) │
│  React 18 + Vite       │  │ React 18 + Vite         │
│  Web Worker (ML/UPGMA) │  │ Passive Cluster Reader  │
└───────────┬────────────┘  └────────────┬────────────┘
            │ Read/Write                 │ Read/Write
            ▼                            ▼
   ~/Sync/rss-sync/           /Documents/rss-sync/
            ▲                            ▲
            └────── Syncthing (P2P) ─────┘
```

| Layer | Technology | Rationale |
| --- | --- | --- |
| **Shared UI** | React 18, TypeScript, Vite, Tailwind CSS, Zustand, `DOMPurify` | Single frontend codebase; Zustand holds the in-memory folded state loaded from disk. |
| **macOS Shell** | Tauri v2 (`@tauri-apps/plugin-fs`, `@tauri-apps/plugin-http`) | ~5 MB native macOS app; direct filesystem access to the Syncthing folder; native HTTP bypasses CORS. |
| **Android Shell** | Capacitor (`@capacitor/filesystem`, `CapacitorHttp`, `@capacitor/app`) | Native Android WebView; native HTTP bypasses CORS; handles Android back button and lifecycle events. |
| **RSS & Extraction** | `fast-xml-parser` + `@mozilla/readability` | Pure TypeScript RSS/Atom parsing and full-text extraction for both truncated feeds and standalone web URLs. |
| **Sync Transport** | Syncthing (P2P) | Zero-cost, encrypted peer-to-peer file sync between macOS and Android. |
| **Clustering (Mac)** | `@huggingface/transformers` (Web Worker) | Runs exclusively on macOS using `Xenova/bge-base-en-v1.5` + UPGMA + c-TF-IDF topic labeling; writes `clusters.json` for Android to read. |

## 2. File-Based Data Model (Conflict-Free Layout)

To prevent Syncthing `*.sync-conflict-*` files, **no two devices ever write to the same mutable file**.

```text
rss-sync/
├── .stignore                   # Excludes Mac-only caches (e.g., embeddings)
├── feeds.json                  # Subscribed feed URLs & metadata (rarely edited)
├── articles/
│   └── <article_id>.json       # Immutable once written (RSS items & saved web URLs)
├── state/
│   ├── mac.ndjson              # Append-only log; ONLY macOS writes here
│   └── android.ndjson          # Append-only log; ONLY Android writes here
└── clusters.json               # Written ONLY by macOS; Android reads passively
```

### 2.1 File Schemas

#### `feeds.json`

```typescript
export interface Feed {
  id: string;           // SHA-256(normalizedUrl)[:16]
  url: string;
  title: string;
  siteUrl?: string;
  etag?: string;        // Conditional GET
  lastModified?: string;
  lastPolledAt: number; // Epoch ms
}
```

#### `articles/<article_id>.json` (Immutable)

Written once when an article is discovered via RSS or manually saved via URL. Standalone saved URLs use the reserved sentinel `feedId: "manual"` so they are never polled as RSS feeds while still participating in reading progress, sync, clustering, and filtering.

```typescript
export interface Article {
  id: string;           // SHA-256(feedId + ":" + (guid || normalizedUrl))[:16]
  feedId: string;       // Feed ID from feeds.json, or "manual" for standalone saved URLs
  sourceName?: string;  // Publication/site name (e.g., Readability siteName or hostname for manual links)
  guid: string;
  url: string;
  title: string;
  author?: string;      // Normalized author name (email wrappers stripped)
  summary: string;      // Plaintext snippet (~500 chars)
  contentHtml: string;  // Full RSS content or Readability-extracted HTML
  publishedAt: number;  // Epoch ms (defaults to fetchedAt for manual URLs if absent)
  fetchedAt: number;    // Epoch ms
}
```

#### `state/<device_id>.ndjson` (Append-Only Log)

One JSON object per line. Each interaction appends a single line to the current device's file (`mac.ndjson` or `android.ndjson`):

```json
{"articleId":"a1b2c3d4e5f60718","feedId":"9f8e7d6c5b4a3210","readPercentage":64,"ts":1764320145120}
{"articleId":"a1b2c3d4e5f60718","feedId":"9f8e7d6c5b4a3210","isSaved":true,"ts":1764320150000}
```

```typescript
export interface StateEvent {
  articleId: string;
  feedId: string;
  readPercentage?: number;    // 0–100
  isSaved?: boolean;
  isArchived?: boolean;
  isNotInterested?: boolean;
  ts: number;                 // Epoch ms
}
```

#### `clusters.json` (Written by macOS Only)

```typescript
export interface ClusterFile {
  updatedAt: number;
  clusters: Array<{
    id: string;
    label: string;            // Concise topic label (c-TF-IDF keyphrases, e.g. "Rust & Lifetimes")
    articleIds: string[];     // Members (length >= 2)
    keywords?: string[];      // Top c-TF-IDF topic keywords
    medoidTitle?: string;     // Representative medoid article title
  }>;
}
```

## 3. State Folding, Sync & Compaction

### 3.1 Folding State in Memory (`src/store/stateLoader.ts`)

On app startup, window/app focus, or manual refresh:

1. List and read all `state/*.ndjson` files in `rss-sync/state/`.
2. Parse each line (ignoring any malformed trailing partial line in case Syncthing is mid-write).
3. Fold all events by `articleId` into a `Record<string, ArticleState>` in Zustand:
   * **`readPercentage`:** Monotonic maximum (`Math.max(existing.readPercentage, event.readPercentage)`).
   * **`isSaved`, `isArchived`, `isNotInterested`:** Per-field Last-Write-Wins (LWW) based on `event.ts`.
   * **`updatedAt`:** Latest `event.ts` for the article (used to sort the **In Progress** section).

### 3.2 Log Compaction & Pruning

* When a device's own `.ndjson` file exceeds **500 lines** (or once every 7 days), the device folds its *own* events into one canonical line per `articleId`, writes to `state/<device_id>.ndjson.tmp`, and atomically renames it over `state/<device_id>.ndjson`.
* **Retention Pruning (macOS):** On startup (max once per day), macOS deletes `articles/<id>.json` files older than 90 days where the folded state has `isSaved === false`. Manually saved URLs (`isSaved: true`) are preserved until explicitly unsaved/archived. Syncthing automatically propagates deletions to Android.

## 4. Platform Abstraction Layer (`src/platform/adapter.ts`)

All filesystem and network calls go through a single interface so React components remain 100% platform-agnostic:

```typescript
export interface PlatformAdapter {
  deviceId: 'mac' | 'android';
  isDesktop: boolean;
  getSyncRoot(): Promise<string>;
  readTextFile(relativePath: string): Promise<string | null>;
  writeTextFile(relativePath: string, content: string): Promise<void>;
  appendTextFile(relativePath: string, line: string): Promise<void>;
  listDir(relativePath: string): Promise<string[]>;
  deleteFile(relativePath: string): Promise<void>;
  httpGet(url: string, headers?: Record<string, string>): Promise<{
    status: number;
    body: string;
    headers: Record<string, string>;
  }>;
}
```

* **macOS Implementation (`tauriAdapter.ts`):** `isDesktop: true`. Uses `@tauri-apps/plugin-fs` pointed at the user-configured Syncthing folder (e.g., `~/Sync/rss-sync`) and `@tauri-apps/plugin-http`.
* **Android Implementation (`capacitorAdapter.ts`):** `isDesktop: false`. Uses `@capacitor/filesystem` pointed at `Directory.Documents` (`rss-sync/`) and `CapacitorHttp.get()`.
  * *Android Storage Note:* Configure the Android Syncthing app to sync the same `Documents/rss-sync` folder. On Android 11+, grant the app storage access so both Syncthing and Capacitor can read/write `rss-sync/`.

## 5. Core Feature Implementations

### 5.1 On-Device RSS Fetching & Full-Text Extraction (`src/services/fetcher.ts`)

* Triggered on app startup (if `lastPolledAt > 20 min`), manual pull-to-refresh, or when adding a new feed.
* Uses `adapter.httpGet()` with `If-None-Match` (`etag`) and `If-Modified-Since` (`lastModified`). Skips parsing on `304 Not Modified`.
* Parses RSS 2.0 / Atom XML via `fast-xml-parser`. Normalizes `author` by stripping email wrappers (e.g., `noreply@substack.com (Jane Doe)` $\rightarrow$ `Jane Doe`).
* **Full-Text Extraction:** If the feed item's stripped text is `< 400` characters, fetches `item.link` via `adapter.httpGet()` and runs `@mozilla/readability` on a `DOMParser` document to extract clean article HTML.
* Writes each new article to `articles/<id>.json` if it does not already exist.

### 5.2 Save Standalone Article URL (`src/services/articleSaver.ts`)

Allows the user to save any blog post or web article URL directly into their reading list and read it identically to RSS articles:

1. **UI Placement:** Located in the **Feeds Manager** view right alongside the **Subscribe to RSS Feed** form (as a dedicated "Save Article URL" input + button).
2. **Ingestion Flow:**
   * Validates `http`/`https` URL and computes deterministic ID `SHA-256("manual:" + normalizedUrl)[:16]`.
   * Fetches the page HTML via `adapter.httpGet(url)` (CORS-free on both Tauri and Capacitor).
   * Parses with `DOMParser` + `@mozilla/readability` to extract `title`, `byline` (`author`), `siteName` (`sourceName`, falling back to `new URL(url).hostname`), `excerpt` (`summary`), and `content` (`contentHtml`).
   * Writes the immutable `articles/<id>.json` file with `feedId: "manual"`.
   * Appends an initial `StateEvent` to `state/<deviceId>.ndjson` with `{ articleId, feedId: "manual", isSaved: true, ts: Date.now() }`.
3. **Unified Reading Experience:** Because it uses the exact same `articles/<id>.json` and `state/*.ndjson` format, the saved article automatically appears in **Saved** and **Inbox**, moves into **In Progress** once reading starts, syncs via Syncthing, supports Tauri autoscroll, and is filterable by Author/Source.

### 5.3 Substack-Style Read Tracking & Desktop Autoscroll

* **Read Tracking (`src/hooks/useReadTracker.ts`):**
  * Attaches a `1000ms` throttled `scroll` listener with `{ passive: true }`.
  * Tracks `maxPctRef` in a `useRef` (never `useState`) to prevent React re-render thrashing.
  * When `pct > maxPctRef.current`, appends a single `StateEvent` line to `state/<deviceId>.ndjson` via `adapter.appendTextFile()` and updates the Zustand store.
  * Flushes on `visibilitychange` (macOS) and `@capacitor/app` `appStateChange` (Android) so final scroll progress is never lost when backgrounding the app.
* **Autoscroll to Last Read Position (`src/hooks/useRestoreScroll.ts` — Tauri Desktop Only):**
  * Gated on `adapter.isDesktop === true` (no-op on Android/Capacitor for v1).
  * On `ReaderView` mount when `0 < readPercentage < 100`, jumps instantly (`behavior: 'instant'`) to `targetY = Math.max(0, (readPercentage / 100) * el.scrollHeight - window.innerHeight)`.
  * Uses a `ResizeObserver` for 1.5 seconds post-mount to adjust for lazy-loaded image reflow, immediately disconnecting on the first `wheel`, `pointerdown`, or `keydown` event so it never fights user scrolling.

### 5.4 Article Clustering (macOS Only — Priority 4)

Clustering runs exclusively on macOS to avoid mobile battery/RAM overhead, while Android reads the resulting `clusters.json` passively.

1. **Embedding Storage (Local-Only):** Store embeddings in macOS local app data (`appDataDir/embeddings.json`) — **outside** the Syncthing folder — so raw float32 vectors are never synced to Android.
2. **Embedding Generation:**
   * Runs inside a Vite Web Worker on macOS whenever new articles are fetched or saved.
   * Input text: `title + "\n" + summary` (falling back to stripped `contentHtml` excerpt when `summary` is short, up to 1500 chars).
   * Model: `@huggingface/transformers` (`Xenova/bge-base-en-v1.5`, quantized `q8` ONNX, 768 dims, `cls` pooling, cached locally).
   * Normalize vectors to unit $L_2$ length.
3. **Clustering Algorithm (Mean-Centered UPGMA Agglomerative Hierarchical):**
   * Filter to unread, non-archived, non-"not interested" articles from the last 14 days ($N \approx 50\text{–}300$).
   * Apply dampened batch mean-centering ($v'_i = \text{normalize}(v_i - \alpha \mu)$ with shrinkage $\alpha = 0$ for $N < 8$, ramping up to $0.85$) to mitigate embedding anisotropy.
   * Compute pairwise cosine distance $d(u, v) = 1 - (u \cdot v)$.
   * Merge closest clusters using **Average Linkage (UPGMA)** until minimum distance exceeds $\tau = 0.50$.
   * Keep clusters with `articleIds.length >= 2`.
4. **Topic Labeling & Output (c-TF-IDF):**
   * Score unigrams and bigrams across each cluster using class-based TF-IDF (c-TF-IDF) weighted by intra-cluster article coverage, filtering stopwords/boilerplate and deduplicating overlapping n-grams.
   * Format the top 1–2 non-overlapping phrases into a concise filter-friendly topic `label` (with medoid article title stored in `medoidTitle` as fallback) and expose top `keywords`.
   * Write `rss-sync/clusters.json` via `adapter.writeTextFile()`. Syncthing replicates it to Android.

### 5.5 Core UI Views, Filtering & Android Ergonomics

* **Views:**
  1. **Inbox:** `isArchived === false && isNotInterested === false`, sorted by `publishedAt DESC`, with a toggle for **Clustered View** (grouped by `clusters.json`) vs. **Chronological View**.
  2. **In Progress:** `readPercentage > 0 && readPercentage < 90 && !isArchived && !isNotInterested`, sorted by `state.updatedAt DESC` (most recently read first), with a progress bar and `%` badge on each card.
  3. **Saved:** `isSaved === true` (includes both bookmarked RSS items and manually saved article URLs).
  4. **Archived:** `isArchived === true`.
  5. **Feeds Manager:** Contains two top forms — **Subscribe to RSS Feed** and **Save Article URL** — plus the list of subscribed feeds, Syncthing folder path config, and manual refresh trigger.
  6. **Reader View:** `DOMPurify.sanitize(article.contentHtml)`, sticky top progress bar, bottom action bar (`Save`, `Archive`, `Not Interested`, `Open Original`).
* **Source, Author & Topic Filtering (`FilterBar`):**
  * Ephemeral Zustand/view filter state (`feedIds: Set<string>`, `authors: Set<string>`, `topicIds: Set<string>`) composed across Inbox, In Progress, Saved, and Archived.
  * Multi-select OR within a facet, AND across facets. Source options include subscribed feeds from `feeds.json` plus `"Saved Links"` (or `sourceName`) for manually saved URLs; Topic options are populated from `clusters.json`.
  * Clicking a source, author, or topic badge on any `ArticleCard` toggles that filter immediately.
* **Android Back Button:** Register `App.addListener('backButton', ...)` via `@capacitor/app` to navigate from Reader View back to the active list instead of closing the app.

## 6. Repository Structure

```text
rss-reader/
├── src/
│   ├── platform/
│   │   ├── adapter.ts              # PlatformAdapter interface
│   │   ├── tauriAdapter.ts         # macOS FS + HTTP implementation
│   │   └── capacitorAdapter.ts     # Android FS + HTTP implementation
│   ├── services/
│   │   ├── fetcher.ts              # RSS/Atom XML parser + Readability
│   │   ├── articleSaver.ts         # Standalone web URL extraction & save
│   │   ├── stateManager.ts         # NDJSON reader, folder, appender, compactor
│   │   └── cluster.worker.ts       # macOS Web Worker (embeddings + UPGMA)
│   ├── store/
│   │   └── useRssStore.ts          # Zustand store (feeds, articles, folded states, clusters, filters)
│   ├── hooks/
│   │   ├── useReadTracker.ts       # Throttled passive scroll tracker
│   │   ├── useRestoreScroll.ts     # Tauri desktop autoscroll to last read %
│   │   └── useAppLifecycle.ts      # Reload state on focus / appStateChange
│   ├── components/                 # ArticleList, FilterBar, ClusterCard, ReaderView, FeedManager
│   └── App.tsx
├── src-tauri/                      # Tauri v2 macOS configuration & Rust shell
├── android/                        # Capacitor Android project
├── capacitor.config.ts
├── vite.config.ts
└── package.json
```

## 7. Implementation Milestones

1. **Milestone 1 — Shared Core & Platform Adapter:**
   * Scaffold Vite + React + TypeScript + Tailwind + Zustand.
   * Add Tauri v2 (`src-tauri/`) and Capacitor (`android/`).
   * Implement `PlatformAdapter` for both macOS and Android and verify reading/writing a test file in the Syncthing folder.
2. **Milestone 2 — RSS Fetching, Standalone URLs, Reader & Local State:**
   * Implement `fetcher.ts` (`fast-xml-parser` + `@mozilla/readability`) and `articleSaver.ts` (standalone URL ingestion with `feedId: "manual"` and `isSaved: true`).
   * Build **Inbox**, **In Progress** (sorted by `updatedAt DESC`), **Saved**, **Archived**, and **Feeds Manager** (with both *Subscribe to RSS Feed* and *Save Article URL* forms).
   * Build `FilterBar` (Source + Author multi-select) composed across all list views.
   * Build sanitized `ReaderView`, `useReadTracker`, action buttons (`Save`, `Archive`, `Not Interested`), and Tauri-only `useRestoreScroll`.
3. **Milestone 3 — Syncthing P2P Verification & Compaction:**
   * Configure Syncthing between macOS (`~/Sync/rss-sync`) and Android (`Documents/rss-sync`).
   * Verify offline edits on both devices fold cleanly on reconnect without sync conflicts.
   * Add `.ndjson` log compaction and 90-day article pruning (preserving `isSaved: true` articles).
4. **Milestone 4 — macOS Clustering:**
   * Implement `cluster.worker.ts` with `@huggingface/transformers` (`Xenova/bge-base-en-v1.5`) + mean-centered UPGMA clustering + c-TF-IDF topic labeling.
   * Write `clusters.json` from macOS and wire the Clustered View toggle and Topic filters in `FilterBar` on both macOS and Android.

## 8. Sample RSS Feed URLs for Development and Testing

* `https://arpitbhayani.me/rss.xml`
* `https://tdd.cat/rss.xml`