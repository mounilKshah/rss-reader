# Implementation Plan: 2IIM Curated Reading List ("Blogs" Section)

## Overview

This plan integrates Bharath's Curated Reading List (`online.2iim.com/cat-exam/blogs/bharaths-curated-reading-list-for-cat-exam-2-2/`) into the Reading App across **macOS (Tauri)** and **Android (Capacitor)** using a three-part architecture:

1. **One-Time Historical Batch Extraction (Mac Python Script):** Crawls all existing weekly posts and genre hub pages, resolves shortened URLs (`bit.ly`, `bbc.in`, etc.), routes paywalled domains through Freedium (`freedium-mirror.cfd`), extracts clean sanitized HTML, and writes an isolated archive into `<syncRoot>/blogs/`.
2. **Ongoing Weekly Feed Ingestion (macOS & Android):** Polls the WordPress RSS feed on-device to fetch new weekly reading lists without relying on the Mac being awake, with lazy 2nd-hop article fetching on tap.
3. **Dedicated "Blogs" UI Section:** Keeps the 1,000+ historical articles completely separate from the main **Inbox**, while reusing `ReaderView`, `useReadTracker`, `useActiveReadingTimer`, and per-device CRDT NDJSON state logs.

---

## 1. Storage Layout & Sync Strategy

Storing 1,000+ historical blogs inside `articles/` would clutter the Inbox and slow down startup directory scans over the Android Capacitor bridge. Instead, isolate them under `<syncRoot>/blogs/` with a single manifest file:

```text
<syncRoot>/
├── articles/                   # Unchanged: Inbox & Saved RSS/web/paper items
├── digests/                    # Unchanged: tdd.cat 7-day rolling digests
├── blogs/                      # NEW: Isolated 2IIM Blogs storage
│   ├── index.json              # Single manifest of all archive blogs (~400 KB)
│   ├── items/
│   │   └── <id>.json           # Full sanitized HTML per blog (loaded lazily on tap)
│   ├── weekly/
│   │   └── <post-slug>.json    # Write-once weekly link lists from WP RSS feed
│   └── batch_failures.json     # Skipped/dead/paywalled URLs for optional retry
└── state/
    └── <device>.ndjson         # Existing CRDT log (read progress, saved, archived, notInterested)
```

### Key Design Properties
- **Fast Android Startup:** Opening the **Blogs** tab reads one file (`blogs/index.json`) instead of scanning 1,000+ JSON files. Full article HTML (`blogs/items/<id>.json`) is loaded lazily only when opening an item in `ReaderView`.
- **Conflict-Free CRDT State:** Every blog uses the deterministic ID `SHA-256(canonicalUrl).slice(0, 16)`. Read status, scroll progress, `isSaved`, and `notInterested` append strictly to `state/<device>.ndjson`—never mutating `blogs/index.json` or `blogs/items/*.json`.
- **Atomic Writes:** Both the Mac Python script and the app write to `.tmp` and rename atomically so Syncthing never syncs partial files.

---

## 2. Data Models (`src/types/blogs.ts`)

```ts
export interface BlogIndexEntry {
  id: string;              // SHA-256(canonicalUrl).slice(0, 16)
  title: string;
  url: string;             // Original canonical URL (never the Freedium wrapper URL)
  domain: string;          // e.g. "aeon.co", "nytimes.com"
  author: string;
  summary: string;         // First ~300 chars of plain text
  wordCount: number;
  genre: string;           // e.g. "Psychology & Philosophy", "Economy & Business", "Weekly Archive"
  sourcePostUrl: string;   // Which 2IIM hub/weekly page linked this article
  publishedYear?: number;  // Extracted from 2IIM post slug/date when available
  fetchedViaFreedium: boolean;
  fetchedAt: number;
}

export interface BlogContent {
  id: string;
  title: string;
  url: string;
  author: string;
  sourceName: string;      // e.g. "2IIM Blogs — Philosophy"
  contentHtml: string;     // Sanitized HTML compatible with ReaderView
  wordCount: number;
  fetchedAt: number;
}

export interface WeeklyBlogLink {
  id: string;              // SHA-256(canonicalUrl).slice(0, 16)
  title: string;
  url: string;
  domain: string;
  needsFreedium: boolean;
  position: number;
}

export interface WeeklyBlogPost {
  slug: string;            // Deterministic filename key from WP post URL
  title: string;           // e.g. "Bharath's Curated Reading List – Dec 4th Week"
  postUrl: string;
  publishedAt: number;
  fetchedAt: number;
  links: WeeklyBlogLink[];
}
```

---

## 3. Part A: One-Time Historical Batch Extraction (Mac Python Script)

Create `scripts/batch_extract_2iim.py` on macOS (upgraded from `test_scrape_2iim.py`) to populate `<syncRoot>/blogs/`.

### Dependencies
```bash
pip install requests beautifulsoup4 trafilatura nh3
```

### Pipeline Stages
1. **Full Discovery:**
   - Crawl all paginated pages of `https://online.2iim.com/cat-exam/blogs/tag/bharaths-curated-reading-list/` until HTTP `404`.
   - Crawl the main hub page (`https://online.2iim.com/cat-exam/blogs/bharaths-curated-reading-list-for-cat-exam-2-2/`) and all linked genre pages.
   - Strip query strings and fragments (`?share=facebook`, `#...`) when collecting 2IIM post URLs.
2. **Link Extraction:**
   - Extract all outbound `<a href>` links and bare `http(s)://` URLs inside `.entry-content`.
   - Filter out `IGNORED_DOMAINS` (`online.2iim.com`, `2iim.com`, `facebook.com`, `instagram.com`, `twitter.com`, `x.com`, `youtube.com`, `t.me`, `linkedin.com`, `whatsapp.com`, `quora.com`, app stores).
3. **URL Resolution & Deduplication:**
   - Resolve shorteners (`bit.ly`, `bbc.in`, `tinyurl.com`, `nyti.ms`, `econ.st`, `wapo.st`, `theatln.tc`, etc.) via `HEAD`/`GET` redirects.
   - Canonicalize URLs by stripping tracking parameters (`utm_*`, `fbclid`, `gclid`, `mc_cid`, `mc_eid`).
   - Compute deterministic `id = hashlib.sha256(canonical_url.encode()).hexdigest()[:16]`.
4. **Genre & Year Tagging:**
   - Infer `genre` from the 2IIM `sourcePostUrl` slug:
     - `psychology` / `philosophy` → `"Psychology & Philosophy"`
     - `technology` / `science` → `"Science & Tech"`
     - `economy` / `business` → `"Economy & Business"`
     - `politics` / `society` → `"Politics & Society"`
     - `humans` / `history` → `"Culture & History"`
     - `fiction` / `literature` → `"Literature & Fiction"`
     - Fallback → `"Weekly Archive"`
   - Extract 4-digit `publishedYear` from the 2IIM post slug if present.
5. **Resumable Fetching & Freedium Routing:**
   - Skip fetching if `<syncRoot>/blogs/items/<id>.json` already exists on disk.
   - **Freedium Domains:** `medium.com`, `nytimes.com`, `washingtonpost.com`, `bloomberg.com`, `reuters.com`, `economist.com`, `ft.com`.
     - Rewrite fetch URL to `https://freedium-mirror.cfd/<canonicalUrl>` (never overwrite the stored canonical `url`).
     - Throttle concurrent Freedium requests with `threading.Semaphore(2)` + `0.5s` delay to prevent rate-limiting.
     - Parse Freedium HTML (`Freedium-cfd/web`) directly via `div.main-content` or `.prose`, strip wrapper chrome (`nav`, `header`, `footer`, `dialog`, `.report-problem`, and the `"Freedium has served over..."` banner), and reject HTTP 200 soft-error pages.
   - **Standard Domains:** Fetch directly and extract clean HTML via `trafilatura.extract(..., output_format="html", include_tables=True, include_comments=False)`.
   - Reject stubs with `< 250` words and log all failed/skipped URLs with reason codes to `<syncRoot>/blogs/batch_failures.json`.
6. **Sanitization & Atomic Write:**
   - Sanitize extracted HTML using `nh3.clean()` with the app's allowed tags (`h2`, `h3`, `h4`, `p`, `ul`, `ol`, `li`, `blockquote`, `pre`, `code`, `strong`, `em`, `a`, `table`, `thead`, `tbody`, `tr`, `th`, `td`, `br`).
   - Atomically write `<syncRoot>/blogs/items/<id>.json`.
   - Rebuild and atomically write `<syncRoot>/blogs/index.json` sorted by `publishedYear` descending, then `title`.

---

## 4. Part B: Ongoing Weekly Feed Ingestion (macOS & Android)

New weekly reading lists are fetched directly on whichever device opens the app first, mirroring the `tdd.cat` Digest architecture.

### Feed Endpoints
- **Primary Tag RSS Feed:** `https://online.2iim.com/cat-exam/blogs/tag/bharaths-curated-reading-list/feed/`
- **Fallback Category RSS Feed:** `https://online.2iim.com/cat-exam/blogs/category/cat-reading-list/reading-list-this-week/feed/`

### Service Flow (`src/services/iimBlogsService.ts`)
1. **Sync Weekly Roundups (1st-hop):**
   - Fetch the WordPress RSS XML via the platform HTTP adapter (`@tauri-apps/plugin-http` on macOS, `CapacitorHttp` on Android to bypass WebView CORS).
   - Take the latest 8–10 `<item>` entries and derive a deterministic `slug` from each post URL.
   - If `blogs/weekly/<slug>.json` already exists locally (synced from the other device), skip it.
   - Otherwise, fetch the post HTML, parse `.entry-content` via `DOMParser`, extract outbound links (filtering `IGNORED_DOMAINS`), and atomically write `blogs/weekly/<slug>.json`.
2. **On-Demand Article Reading (2nd-hop):**
   - When the user taps a link in a weekly post:
     1. Check if `blogs/items/<id>.json` already exists locally; if so, open it immediately offline.
     2. Otherwise, fetch via platform HTTP. If the hostname matches `FREEDIUM_DOMAINS`, fetch `https://freedium-mirror.cfd/<url>` and extract `div.main-content` / `.prose` (stripping Freedium chrome); otherwise run the existing Readability + `sanitizeArticleHtml()` pipeline.
     3. Cache the extracted `BlogContent` to `blogs/items/<id>.json` atomically so subsequent reads work offline.
3. **Optional Mac Auto-Prefetch:**
   - Schedule `python3 scripts/batch_extract_2iim.py --max-pages 1` weekly via macOS `launchd` (`Nice: 10`, `ProcessType: Background`) to automatically pre-download new weekly articles into `<syncRoot>/blogs/items/` for offline Android reading.

---

## 5. Part C: Platform Adapter & Store Integration

### Platform Adapter (`src/platform/adapter.ts`)
Add 6 filesystem methods to `TauriPlatformAdapter` and `CapacitorPlatformAdapter`:

| Method | Purpose |
| :--- | :--- |
| `readBlogsIndex()` | Reads and parses `<syncRoot>/blogs/index.json` (returns `[]` if missing) |
| `readBlogItem(id)` | Reads `<syncRoot>/blogs/items/<id>.json` lazily when opening `ReaderView` |
| `writeBlogItemAtomic(id, item)` | Atomic `.tmp` → rename write for on-demand weekly fetches |
| `listWeeklyBlogFiles()` | Lists filenames in `<syncRoot>/blogs/weekly/` |
| `readWeeklyBlogFile(name)` | Reads a cached weekly roundup JSON |
| `writeWeeklyBlogFileAtomic(name, data)` | Atomic write for newly discovered weekly posts |

- **Tauri Capabilities (`src-tauri/capabilities/default.json`):** Ensure `http:default` allows `https://online.2iim.com/*`, `https://freedium-mirror.cfd/*`, and `https://*` for 2nd-hop article fetches.

### Store Slice (`src/store/useRssStore.ts`)
- **State:**
  - `blogsIndex: BlogIndexEntry[]`
  - `weeklyBlogPosts: WeeklyBlogPost[]`
  - `activeBlogContent: BlogContent | null`
  - `isRefreshingWeeklyBlogs: boolean`
- **Actions:**
  - `loadBlogs()` — lazily loads `blogs/index.json` and `blogs/weekly/*.json` when the **Blogs** tab is opened.
  - `refreshWeeklyBlogs()` — runs `iimBlogsService.syncWeeklyPosts()` and reloads `weeklyBlogPosts`.
  - `openBlog(entry)` — reads `blogs/items/<id>.json` (or fetches on demand for weekly links) and opens `ReaderView`.
  - `promoteBlogToSaved(entry)` — appends `{ itemId: entry.id, isSaved: true, isDeleted: false, ts }` to `state/<device>.ndjson`.
  - `hideBlog(id)` — appends `{ itemId: id, notInterested: true, ts }` to `state/<device>.ndjson`.

---

## 6. Part D: UI — Dedicated "Blogs" Section (`src/components/BlogsTab.tsx`)

Add a dedicated **Blogs** tab to the main navigation bar so historical blogs never appear in the **Inbox**.

### Layout & Controls
1. **Top Segmented Switcher:**
   - **Archive (Default):** Displays the batch-extracted historical blogs from `blogs/index.json`.
   - **Weekly:** Displays recent weekly 2IIM roundups grouped by post with CSS `position: sticky` post headers and inline **Read**, **Save**, and **Hide** actions.
2. **Archive Toolbar:**
   - **Search:** Instant client-side filter over `title`, `domain`, and `summary`.
   - **Genre Chips:** `All`, `Psychology & Philosophy`, `Science & Tech`, `Economy & Business`, `Politics & Society`, `Culture & History`, `Literature & Fiction`, `Weekly Archive`.
   - **Status Filter:** `Unread` (default), `Saved`, `Read`, `All` — joined against CRDT `itemStates[entry.id]`.
   - **Sort Options:** `Random Pick / Shuffle`, `Shortest First`, `Longest First`, `Newest Year`.
3. **Performance on Android:** Render the Archive list in paginated chunks (e.g., 50 items with a "Load more" trigger or lightweight virtualization) so 1,000+ rows scroll smoothly at 60 fps.
4. **ReaderView Integration (`src/components/ReaderView.tsx`):**
   - Pass `BlogContent` into `ReaderView` using the existing article prop shape so `useReadTracker` and `useActiveReadingTimer` work automatically.
   - Keep **Open Original** pointing to the canonical `url` (never the Freedium URL).

---

## 7. Implementation Order & Verification

1. **Phase 1 — Mac Batch Script:** Build `scripts/batch_extract_2iim.py`, run it against the full 2IIM archive into `<syncRoot>/blogs/`, and review `batch_failures.json` to tune `FREEDIUM_DOMAINS` / `IGNORED_DOMAINS`.
2. **Phase 2 — Types & Platform Adapters:** Add `src/types/blogs.ts` and implement the 6 `blogs/` FS methods in `TauriPlatformAdapter` and `CapacitorPlatformAdapter`.
3. **Phase 3 — Weekly Service & Freedium Parser:** Implement `src/services/iimBlogsService.ts` (RSS parser + Freedium DOM extractor + Readability fallback).
4. **Phase 4 — Store & Blogs UI:** Wire `useRssStore.ts`, build `BlogsTab.tsx`, add the **Blogs** navigation tab, and connect `ReaderView.tsx`.
5. **Phase 5 — Cross-Device Verification:**
   - Sync `<syncRoot>/blogs/` to Android via Syncthing and confirm instant loading of `blogs/index.json`.
   - Open an archive blog offline on Android and verify clean rendering in `ReaderView`.
   - Mark a blog as read or hidden on Android and verify the state syncs back to macOS via `state/<device>.ndjson`.