# Technical Specification: Personal RSS Reader (File-Based + Syncthing Edition, v1)

**Scope:** Single-user, zero-server, zero-database RSS/Substack reader for macOS and Android. Uses local flat files synchronized peer-to-peer via Syncthing, with macOS-side article clustering.  
**Non-Goals:** Remote servers, SQL/NoSQL databases, multi-tenancy, authentication, Bionic reading, TTS/Podcast mode.

---

## 1. System Architecture & Tech Stack

The application eliminates both the remote server and database by treating a **Syncthing-managed directory** as the shared storage layer. To bypass browser CORS restrictions and sandboxed filesystem limits, the same React + TypeScript codebase is wrapped in **Tauri (macOS)** and **Capacitor (Android)**.

```text
                [RSS / Substack Feeds]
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
| :--- | :--- | :--- |
| **Shared UI** | React 18, TypeScript, Vite, Tailwind CSS, Zustand, `DOMPurify` | Single frontend codebase; Zustand holds the in-memory folded state loaded from disk. |
| **macOS Shell** | Tauri v2 (`@tauri-apps/plugin-fs`, `@tauri-apps/plugin-http`) | ~5 MB native macOS app; direct filesystem access to the Syncthing folder; native HTTP bypasses CORS. |
| **Android Shell** | Capacitor (`@capacitor/filesystem`, `CapacitorHttp`, `@capacitor/app`) | Native Android WebView; native HTTP bypasses CORS; handles Android back button and lifecycle events. |
| **RSS & Extraction** | `fast-xml-parser` + `@mozilla/readability` | Pure TypeScript RSS/Atom parsing and full-text article extraction without a backend. |
| **Sync Transport** | Syncthing (P2P) | Zero-cost, encrypted peer-to-peer file sync between macOS and Android. |
| **Clustering (Mac)** | `@huggingface/transformers` (Web Worker) or Embedding API | Runs exclusively on macOS to avoid Android RAM/battery drain; writes `clusters.json` for Android to read. |

---

## 2. File-Based Data Model (Conflict-Free Layout)

To prevent Syncthing `*.sync-conflict-*` files, **no two devices ever write to the same mutable file**.

```text
rss-sync/
├── .stignore                   # Excludes Mac-only caches (e.g., embeddings)
├── feeds.json                  # Subscribed feed URLs & metadata (rarely edited)
├── articles/
│   └── <article_id>.json       # Immutable once written (SHA-256(feedId + ":" + guid)[:16])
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
Written once when an article is first discovered. If both devices fetch the same article while offline, deterministic IDs ensure identical filenames and content.
```typescript
export interface Article {
  id: string;           // SHA-256(feedId + ":" + (guid || url))[:16]
  feedId: string;
  guid: string;
  url: string;
  title: string;
  author?: string;
  summary: string;      // Plaintext snippet (~500 chars)
  contentHtml: string;  // Full RSS content or Readability-extracted HTML
  publishedAt: number;  // Epoch ms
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
    label: string;            // Medoid article title
    articleIds: string[];     // Members (length >= 2)
  }>;
}
```

---

## 3. State Folding, Sync & Compaction

### 3.1 Folding State in Memory (`src/store/stateLoader.ts`)
On app startup, window/app focus, or manual refresh:
1. List and read all `state/*.ndjson` files in `rss-sync/state/`.
2. Parse each line (ignoring any malformed trailing partial line in case Syncthing is mid-write).
3. Fold all events by `articleId` into a `Record<string, ArticleState>` in Zustand:
   * **`readPercentage`:** Monotonic maximum (`Math.max(existing.readPercentage, event.readPercentage)`).
   * **`isSaved`, `isArchived`, `isNotInterested`:** Per-field Last-Write-Wins (LWW) based on `event.ts`.

### 3.2 Log Compaction
To prevent `mac.ndjson` and `android.ndjson` from growing indefinitely:
* When a device's own `.ndjson` file exceeds **500 lines** (or once every 7 days), the device folds its *own* events into one canonical line per `articleId`, writes to `state/<device_id>.ndjson.tmp`, and atomically renames it over `state/<device_id>.ndjson`.
* **Retention Pruning (macOS):** On startup (max once per day), macOS deletes `articles/<id>.json` files older than 90 days where the folded state has `isSaved === false`. Syncthing automatically propagates the deletions to Android.

---

## 4. Platform Abstraction Layer (`src/platform/adapter.ts`)

All filesystem and network calls go through a single interface so React components remain 100% platform-agnostic:

```typescript
export interface PlatformAdapter {
  deviceId: 'mac' | 'android';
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

* **macOS Implementation (`tauriAdapter.ts`):** Uses `@tauri-apps/plugin-fs` pointed at the user-configured Syncthing folder (e.g., `~/Sync/rss-sync`) and `@tauri-apps/plugin-http`.
* **Android Implementation (`capacitorAdapter.ts`):** Uses `@capacitor/filesystem` pointed at `Directory.Documents` (`rss-sync/`) and `CapacitorHttp.get()`.
  * *Android Storage Note:* Configure the Android Syncthing app to sync the same `Documents/rss-sync` folder. On Android 11+, grant the app storage access (or use the SAF/Documents folder) so both Syncthing and Capacitor can read/write `rss-sync/`.

---

## 5. Core Feature Implementations

### 5.1 On-Device RSS Fetching & Full-Text Extraction (`src/services/fetcher.ts`)
* Triggered on app startup (if `lastPolledAt > 20 min`), manual pull-to-refresh, or when adding a new feed.
* Uses `adapter.httpGet()` with `If-None-Match` (`etag`) and `If-Modified-Since` (`lastModified`). Skips parsing on `304 Not Modified`.
* Parses RSS 2.0 / Atom XML via `fast-xml-parser`.
* **Full-Text Extraction:** If the feed item's stripped text is `< 400` characters, fetches `item.link` via `adapter.httpGet()` and runs `@mozilla/readability` on a `DOMParser` document to extract clean article HTML.
* Writes each new article to `articles/<id>.json` if it does not already exist.

### 5.2 Substack-Style Read Tracking (`src/hooks/useReadTracker.ts`)
* Attaches a `1000ms` throttled `scroll` listener with `{ passive: true }`.
* Tracks `maxPctRef` in a `useRef` (never `useState`) to prevent React re-render thrashing.
* When `pct > maxPctRef.current`, appends a single `StateEvent` line to `state/<deviceId>.ndjson` via `adapter.appendTextFile()` and updates the Zustand store.
* Flushes on `visibilitychange` (macOS) and `@capacitor/app` `appStateChange` (Android) so final scroll progress is never lost when backgrounding the app.

### 5.3 Article Clustering (macOS Only — Priority 4)
Clustering runs exclusively on macOS to avoid mobile battery/RAM overhead, while Android reads the resulting `clusters.json` passively.

1. **Embedding Storage (Local-Only):** Store embeddings in macOS local app data (`appDataDir/embeddings.json`) — **outside** the Syncthing folder — so raw float32 vectors are never synced to Android.
2. **Embedding Generation:**
   * Runs inside a Vite Web Worker on macOS whenever new articles are fetched.
   * Input text: `title + "\n" + summary` (first ~500 chars).
   * Model: `@huggingface/transformers` (`Xenova/all-MiniLM-L6-v2`, quantized ONNX, 384 dims, cached locally) — or optional Gemini `text-embedding-004` API if preferred.
   * Normalize vectors to unit $L_2$ length.
3. **Clustering Algorithm (UPGMA Agglomerative Hierarchical):**
   * Filter to unread, non-archived, non-"not interested" articles from the last 14 days ($N \approx 50\text{–}300$).
   * Compute pairwise cosine distance $d(u, v) = 1 - (u \cdot v)$.
   * Merge closest clusters using **Average Linkage (UPGMA)** until minimum distance exceeds $\tau = 0.35$.
   * Keep clusters with `articleIds.length >= 2`.
4. **Labeling & Output:**
   * Pick the **medoid** article (highest average cosine similarity to other cluster members) and use its title as `label`.
   * Write `rss-sync/clusters.json` via `adapter.writeTextFile()`. Syncthing replicates it to Android.

### 5.4 Core UI Views & Android Ergonomics
* **Views:**
  1. **Inbox:** `isArchived === false && isNotInterested === false`, sorted by `publishedAt DESC`, with a toggle for **Clustered View** (grouped by `clusters.json`) vs. **Chronological View**.
  2. **Saved:** `isSaved === true`.
  3. **Archived:** `isArchived === true`.
  4. **Feeds Manager:** Add/remove RSS URLs, set Syncthing folder path, trigger manual refresh.
  5. **Reader View:** `DOMPurify.sanitize(article.contentHtml)`, sticky top progress bar, bottom action bar (`Save`, `Archive`, `Not Interested`, `Open Original`).
* **Android Back Button:** Register `App.addListener('backButton', ...)` via `@capacitor/app` to navigate from Reader View back to Inbox instead of closing the app.

---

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
│   │   ├── stateManager.ts         # NDJSON reader, folder, appender, compactor
│   │   └── cluster.worker.ts       # macOS Web Worker (embeddings + UPGMA)
│   ├── store/
│   │   └── useRssStore.ts          # Zustand store (feeds, articles, folded states, clusters)
│   ├── hooks/
│   │   ├── useReadTracker.ts       # Throttled passive scroll tracker
│   │   └── useAppLifecycle.ts      # Reload state on focus / appStateChange
│   ├── components/                 # ArticleList, ClusterCard, ReaderView, FeedManager
│   └── App.tsx
├── src-tauri/                      # Tauri v2 macOS configuration & Rust shell
├── android/                        # Capacitor Android project
├── capacitor.config.ts
├── vite.config.ts
└── package.json
```

---

## 7. Implementation Milestones

1. **Milestone 1 — Shared Core & Platform Adapter:**
   * Scaffold Vite + React + TypeScript + Tailwind + Zustand.
   * Add Tauri v2 (`src-tauri/`) and Capacitor (`android/`).
   * Implement `PlatformAdapter` for both macOS and Android and verify reading/writing a test file in the Syncthing folder.
2. **Milestone 2 — RSS Fetching, Reader & Local State:**
   * Implement `fetcher.ts` (`fast-xml-parser` + `@mozilla/readability`) writing immutable `articles/<id>.json` files.
   * Build Inbox, Saved, Archived, Feed Manager, and sanitized Reader View.
   * Implement `useReadTracker` and action buttons appending to `state/<deviceId>.ndjson`.
3. **Milestone 3 — Syncthing P2P Verification & Compaction:**
   * Configure Syncthing between macOS (`~/Sync/rss-sync`) and Android (`Documents/rss-sync`).
   * Verify offline edits on both devices fold cleanly on reconnect without sync conflicts.
   * Add `.ndjson` log compaction and 90-day article pruning.
4. **Milestone 4 — macOS Clustering:**
   * Implement `cluster.worker.ts` with `@huggingface/transformers` (`all-MiniLM-L6-v2`) + UPGMA clustering + medoid labeling.
   * Write `clusters.json` from macOS and wire the Clustered View toggle in the Inbox UI on both macOS and Android.

---

## 8. Sample RSS Feed URLs for Development and Testing

* `https://arpitbhayani.me/rss.xml`
* `https://tdd.cat/rss.xml`