# TDD.cat Digest Tab — Implementation Plan

## 1. Overview & Goals

Add a dedicated **Digest** tab to the Reading App to consume `https://tdd.cat/rss.xml` without cluttering the main Inbox.

### Key Requirements
- **Scope:** Scoped strictly to `tdd.cat` for v1 (no generic multi-feed parser rules).
- **Rolling Window:** Extract and display articles from up to the **previous 7 days** available in the feed.
- **Cross-Platform Processing:** Runs natively on both **macOS (Tauri)** and **Android (Capacitor)** so the digest stays fresh even when the Mac is asleep.
- **Lazy 2nd-Hop Fetching:** Only fetch the daily index pages during sync; fetch individual target articles on demand when the user taps **Read** or **Save**.
- **User Actions:**
  1. **Read Directly:** Opens in `ReaderView` ephemerally without polluting `articles/`.
  2. **Save (Read Later):** Persists to `articles/<id>.json` and marks as saved.
  3. **Not Interested:** Immediately hides the item from the digest (with Undo) and syncs via CRDT state logs.
- **UI Behavior:** Grouped by date with **native CSS sticky date headers** inside the scroll container that transition smoothly as the user scrolls across dates.

---

## 2. Storage Layout & Sync Strategy

Keep `tdd.cat` daily index files isolated from `articles/<id>.json`, while reusing the existing per-device CRDT NDJSON logs for user actions.

```text
<syncRoot>/
├── articles/                  # Existing saved/inbox articles
├── digests/                   # NEW: Write-once daily index files
│   ├── tdd_2026-12-29.json
│   ├── tdd_2026-12-28.json
│   └── ... (auto-pruned after 14 days)
└── state/
    └── <device>.ndjson        # Existing CRDT log (extended with digestHidden / notInterested)
```

### Conflict-Free Dual-Device Fetching
1. **Check-Before-Fetch:** Before fetching a day's URL from `tdd.cat`, both macOS and Android check if `digests/tdd_<YYYY-MM-DD>.json` already exists locally. If synced from the other device, skip fetching.
2. **Write-Once Content:** Never mutate `digests/tdd_*.json` when a user saves or hides an article. Write atomically (`.tmp` → rename) so Syncthing never observes partial files.
3. **CRDT Actions:** All user actions append to `state/<device>.ndjson`, guaranteeing zero write conflicts between macOS and Android.

---

## 3. Data Models (`src/types/digest.ts`)

Create `src/types/digest.ts` to define the daily digest schema:

```ts
export interface DigestItem {
  id: string;        // SHA-256(canonicalUrl).slice(0, 16) — matches Article.id
  title: string;
  url: string;
  domain: string;    // e.g., "lwn.net", "arstechnica.com"
  blurb?: string;    // optional short description from tdd.cat
  position: number;  // original order on the tdd.cat page
}

export interface DigestDay {
  feedId: 'tdd-cat';
  date: string;      // "YYYY-MM-DD"
  sourceUrl: string; // e.g., "https://tdd.cat/..."
  fetchedAt: number; // epoch ms
  items: DigestItem[];
}
```

### CRDT State Extension (`src/types/state.ts`)
Extend the existing `StateEvent` interface persisted to `state/<device>.ndjson`:

```ts
export interface StateEvent {
  // ...existing fields (itemId, isSaved, isDeleted, ts, etc.)
  digestHidden?: boolean;
  notInterested?: boolean; // aligns with macOS recommender negative signal
}
```

---

## 4. Platform Adapter Updates (`src/platform/adapter.ts`)

Both platforms require native HTTP (to bypass WebView CORS on `tdd.cat` and external article URLs) and filesystem helpers for the `digests/` directory.

### Interface Additions
```ts
export interface PlatformAdapter {
  // ...existing methods
  fetchText(url: string): Promise<string>;
  listDigestFiles(): Promise<string[]>;
  readDigestFile(filename: string): Promise<string>;
  writeDigestFileAtomic(filename: string, content: string): Promise<void>;
  deleteDigestFile(filename: string): Promise<void>;
}
```

### Platform Implementations

| Method | macOS (`TauriPlatformAdapter`) | Android (`CapacitorPlatformAdapter`) |
| :--- | :--- | :--- |
| `fetchText(url)` | `@tauri-apps/plugin-http` (`fetch` with `User-Agent` header) | `@capacitor/core` `CapacitorHttp.get({ url, responseType: 'text' })` |
| `listDigestFiles()` | `readDir("<syncRoot>/digests")` (create dir if missing) | `Filesystem.readdir({ path: "digests", directory })` |
| `readDigestFile(name)` | `readTextFile("<syncRoot>/digests/" + name)` | `Filesystem.readFile({ path: "digests/" + name, encoding: UTF8 })` |
| `writeDigestFileAtomic(name, json)` | Write `<name>.tmp`, then `rename` to `<name>` | Write `<name>.tmp`, then `Filesystem.rename` to `<name>` |
| `deleteDigestFile(name)` | `remove("<syncRoot>/digests/" + name)` | `Filesystem.deleteFile({ path: "digests/" + name })` |

### Platform Configuration
- **macOS (`src-tauri/capabilities/default.json`):** Ensure `http:default` permits `https://tdd.cat/*` and `https://*` (for on-demand 2nd-hop article reading).
- **Android (`capacitor.config.ts`):** Ensure `CapacitorHttp: { enabled: true }` is configured so native Android HTTP handles redirects and bypasses WebView CORS.

---

## 5. `tdd.cat` Fetcher & Parser (`src/services/tddDigestService.ts`)

Implement a dedicated service for `https://tdd.cat/rss.xml`:

### Sync Pipeline (`syncLast7Days(adapter: PlatformAdapter)`)
1. **Fetch & Parse RSS XML:**
   - Call `adapter.fetchText('https://tdd.cat/rss.xml')`.
   - Parse with native `DOMParser` (`application/xml`).
   - Extract `<item>` nodes (`link`, `pubDate`).
   - Normalize `pubDate` to `YYYY-MM-DD`, sort descending, and retain entries within the **last 7 days** (capped at 7 unique dates).
2. **Diff Against Local `digests/`:**
   - Call `adapter.listDigestFiles()`.
   - Build a `Set` of existing `tdd_<YYYY-MM-DD>.json` filenames and skip any date already present.
3. **Fetch & Extract Missing Day Pages:**
   - For each missing date, call `adapter.fetchText(dayUrl)` and parse with `DOMParser` (`text/html`).
   - **Link Extraction Rules (`tdd.cat`):**
     - Query `a[href^="http"]` within the main content container (`main, article, body`).
     - Exclude internal `tdd.cat` links, anchor-only links, `mailto:`, RSS links, and social share links.
     - Normalize URLs (strip `utm_*` query params and trailing slashes) and deduplicate.
     - Extract `title = a.textContent.trim()` (skip empty or `< 4` character labels).
     - Extract `domain = new URL(url).hostname.replace(/^www\./, '')`.
     - Extract optional sibling text as `blurb`.
     - Compute `id = sha256(canonicalUrl).slice(0, 16)` using `src/utils/hash.ts`.
   - Write `tdd_<YYYY-MM-DD>.json` via `adapter.writeDigestFileAtomic()`.
4. **Auto-Prune Old Files:**
   - Delete any `tdd_<YYYY-MM-DD>.json` older than **14 days** (maintains a 7-day buffer past the 7-day UI window).

---

## 6. Store Integration (`src/store/useRssStore.ts`)

Add digest state and actions to `useRssStore.ts`:

### State
- `digestDays: DigestDay[]` — sorted descending by `date`, filtered to the last 7 days.
- `digestLoading: boolean`
- `digestError: string | null`
- `ephemeralArticle: Article | null` — holds an on-demand fetched article for direct reading without writing to `articles/`.

### Actions
- `loadDigestsFromDisk(adapter)`: Reads `digests/tdd_*.json` on startup and Syncthing refresh; populates `digestDays`.
- `refreshTddDigest(adapter)`: Runs `tddDigestService.syncLast7Days(adapter)` and reloads `digestDays`.
- `readDigestItem(adapter, item: DigestItem)`:
  1. If `articles[item.id]` already exists locally, open it in `ReaderView`.
  2. Otherwise, fetch `item.url` via `adapter.fetchText()`, run Readability + `sanitizeArticleHtml()`, store in `ephemeralArticle`, and open `ReaderView`.
- `saveDigestItem(adapter, item: DigestItem)`:
  - If `ephemeralArticle?.id === item.id`, persist it directly to `articles/<id>.json`; otherwise invoke `saveArticleUrl(item.url)`.
  - Append `{ itemId: item.id, isSaved: true, isDeleted: false, ts: Date.now() }` to `state/<device>.ndjson`.
- `hideDigestItem(adapter, item: DigestItem)`:
  - Append `{ itemId: item.id, digestHidden: true, notInterested: true, ts: Date.now() }` to `state/<device>.ndjson`.
  - Update in-memory state immediately so the row disappears.
- `undoHideDigestItem(adapter, itemId: string)`:
  - Append `{ itemId, digestHidden: false, notInterested: false, ts: Date.now() }` to `state/<device>.ndjson`.

---

## 7. UI Implementation

### A. Navigation
- Add a **Digest** tab to the main navigation bar.
- Call `loadDigestsFromDisk()` on mount and `refreshTddDigest()` on pull-to-refresh or manual refresh button tap.

### B. `src/components/DigestTab.tsx` (Sticky Date Headers)
Use a single scroll container with `<section>` blocks per day and native CSS `position: sticky` headers so headers stick and push each other smoothly at 60/120fps on both macOS WebKit and Android WebView:

```tsx
<div className="relative h-full overflow-y-auto">
  {visibleDays.map((day) => (
    <section key={day.date} className="relative">
      <header className="sticky top-0 z-10 flex items-center justify-between bg-surface/95 backdrop-blur px-4 py-2 border-b border-border text-xs font-semibold uppercase tracking-wide">
        <span>{formatDigestDate(day.date)}</span>
        <span className="text-muted">{day.items.length} articles</span>
      </header>

      <ul className="divide-y divide-border">
        {day.items.map((item) => (
          <DigestRow
            key={item.id}
            item={item}
            isSaved={Boolean(itemStates[item.id]?.isSaved)}
            onRead={() => readDigestItem(item)}
            onSave={() => saveDigestItem(item)}
            onNotInterested={() => handleHideWithUndo(item)}
          />
        ))}
      </ul>
    </section>
  ))}
</div>
```

> **CSS Requirement:** Ensure no ancestor element between the scroll container (`overflow-y-auto`) and `<header className="sticky top-0">` has `overflow: hidden`, or `position: sticky` will not stick.

### C. `src/components/DigestRow.tsx`
- **Primary Tap:** Calls `onRead()` to open the article directly in `ReaderView` (showing a loading state while fetching).
- **Metadata:** Displays article `title`, `domain`, and optional `blurb`.
- **Action Buttons:**
  - **Save:** Bookmark icon (filled when `isSaved === true`).
  - **Not Interested:** Dismiss/eye-off icon; hides the row immediately and triggers a 4-second **"Hidden from digest · Undo"** toast.

### D. `ReaderView.tsx` Ephemeral Support
- Render `ephemeralArticle` when `activeArticleId` is not found in `articles/`.
- Display a **"Save to Library"** button in the top bar for ephemeral articles; tapping it writes `ephemeralArticle` to `articles/<id>.json` without re-fetching.

---

## 8. Implementation Phases & Verification

### Phase 1: Data & Platform Layer
- [ ] Create `src/types/digest.ts` and extend `StateEvent`.
- [ ] Implement `fetchText` and the 4 `digests/` FS methods in `TauriPlatformAdapter` and `CapacitorPlatformAdapter`.
- [ ] Verify Tauri HTTP capabilities and Capacitor HTTP config.

### Phase 2: Service & Store
- [ ] Implement `src/services/tddDigestService.ts` (RSS parsing, 7-day filter, `tdd.cat` link extraction, 14-day pruning).
- [ ] Wire digest state and actions into `src/store/useRssStore.ts`.
- [ ] Add Vitest unit tests using a saved snapshot of `tdd.cat/rss.xml` and one daily HTML page.

### Phase 3: UI & Reader Integration
- [ ] Build `DigestTab.tsx` and `DigestRow.tsx` with sticky date headers and Undo toast.
- [ ] Add the **Digest** tab to main navigation.
- [ ] Add `ephemeralArticle` rendering and "Save to Library" action to `ReaderView.tsx`.

### Phase 4: Cross-Platform Verification
- [ ] **Android:** Verify `tdd.cat/rss.xml` and daily pages fetch without CORS errors via `CapacitorHttp`.
- [ ] **Android:** Verify sticky headers transition smoothly during scroll and **Not Interested** hides items immediately.
- [ ] **macOS:** Verify Tauri HTTP fetches `tdd.cat` and external articles cleanly.
- [ ] **Syncthing:** Verify `digests/tdd_*.json` created on Android is not re-fetched on macOS, and `digestHidden` / `isSaved` actions sync across devices via `state/<device>.ndjson`.