# Personal RSS Reader — Feature Specification: OPML Import/Export & Reading Dashboard

**Target Architecture:** Primary Application (File-Based + Syncthing Edition — `src/`, `src-tauri/`, `android/`)  
**Tech Stack:** React 18, TypeScript, Tailwind CSS, Zustand (`useRssStore`), Tauri v2 (macOS), Capacitor v6 (Android), `fast-xml-parser`, `pdfjs-dist`, Vitest  
**Sync Model:** Serverless, local-first, conflict-free per-device logs synced via Syncthing

---

## 1. Overview & Objectives

This specification defines two new capabilities for the Personal RSS Reader while preserving its local-first, serverless, Syncthing-compatible architecture:

1. **OPML Subscription Export, Share & Selective Import:** Allow users to export their subscribed feeds to a standard OPML 2.0 file, share that file across users/devices, and selectively choose which feeds to subscribe to when importing an OPML file.
2. **Reading Dashboard & Active Reading-Time Tracker:** Provide a dedicated Dashboard tab featuring a monthly calendar heatmap of actual active reading time (strictly excluding idle or non-reading app time), per-day reading breakdowns, completed counts, and per-article/per-PDF progress tracking.

---

## 2. Feature 1: OPML Export, Share & Selective Import

### 2.1 Functional Requirements

- **Export:** Users can export all currently subscribed feeds from `feeds.json` as a valid OPML 2.0 `.opml` file (`subscriptions-YYYY-MM-DD.opml`).
- **Share:** On Android (Capacitor) and supported browsers, users can share the exported `.opml` file directly through the native OS share sheet (e.g., WhatsApp, Email, Google Drive) in addition to saving locally. On macOS (Tauri), users save the file via the native Save Dialog.
- **Import with Selective Subscription:**
  - Users can pick any `.opml` or `.xml` file from local storage.
  - The app parses both flat and folder-nested OPML structures (compatible with Feedly, Inoreader, NetNewsWire, Miniflux, etc.).
  - Before subscribing, a preview modal lists all valid feeds, grouped by OPML folder if present, with checkboxes, search/filter, Select All / Deselect All, and an indicator for feeds already subscribed.
  - Only the user's selected new feeds are added to `feeds.json` and polled.

### 2.2 OPML Service (`src/services/opml.ts`)

Reuse `fast-xml-parser` (already installed) and `normalizeFeedUrl` / `computeFeedId` from `src/utils/hash.ts`.

#### Data Types

- `ParsedOpmlFeed`:
  - `id: string` — deterministic `SHA-256(normalizeFeedUrl(xmlUrl))[:16]`
  - `url: string` — normalized feed URL (`http:` or `https:` only)
  - `title: string` — `outline.@_title || outline.@_text || hostname`
  - `siteUrl?: string` — `outline.@_htmlUrl` (validated `http:`/`https:`)
  - `folder?: string` — parent `<outline>` text/title when nested
  - `alreadySubscribed: boolean` — matched against `useRssStore.getState().feeds` by `id`
- `OpmlParseResult`:
  - `title?: string` — from `<opml><head><title>`
  - `feeds: ParsedOpmlFeed[]` — deduplicated by `id`
  - `skippedCount: number` — count of invalid, non-HTTP(S), or duplicate outlines

#### Functions

- `serializeFeedsToOpml(feeds: Feed[], documentTitle = 'Personal RSS Reader Subscriptions'): string`
  - Generates UTF-8 XML (`<?xml version="1.0" encoding="UTF-8"?>`) with `<opml version="2.0">`.
  - Includes `<head><title>...</title><dateCreated>RFC-822 timestamp</dateCreated></head>`.
  - Sorts feeds alphabetically by title and outputs `<outline type="rss" text="..." title="..." xmlUrl="..." htmlUrl="..." />` with strict XML attribute escaping (`&`, `<`, `>`, `"`, `'`).
- `parseOpml(xmlContent: string, existingFeedIds: Set<string>): Promise<OpmlParseResult>`
  - Parses with `XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', isArray: (name) => name === 'outline' })`.
  - Recursively walks `<opml><body><outline>` trees:
    - If an outline has `@_xmlUrl`, validate protocol (`http:` or `https:`), normalize URL, compute deterministic `id`, deduplicate within the import batch, and record `folder` from ancestor outlines.
    - If an outline has child `outline` nodes without `@_xmlUrl`, treat its `@_title || @_text` as the folder context and recurse.
  - Throws a typed `OpmlParseError` if the XML is malformed or lacks an `<opml><body>` root.

### 2.3 Platform Adapter Extensions (`src/platform/`)

Add two platform-agnostic methods to `PlatformAdapter` in `src/platform/adapter.ts`:

```ts
exportTextFile(
  filename: string,
  content: string,
  mimeType: string,
  options?: { share?: boolean }
): Promise<{ savedPath?: string; shared?: boolean }>;

pickTextFile(
  extensions: string[]
): Promise<{ name: string; content: string } | null>;
```

#### Per-Platform Implementation

| Adapter | `exportTextFile` | `pickTextFile` |
| --- | --- | --- |
| **`TauriPlatformAdapter`** (`src/platform/tauriAdapter.ts`) | Uses `@tauri-apps/plugin-dialog` `save({ defaultPath: filename, filters: [{ name: 'OPML', extensions: ['opml', 'xml'] }] })` and `@tauri-apps/plugin-fs` `writeTextFile()`. | Uses `@tauri-apps/plugin-dialog` `open({ multiple: false, filters: [{ name: 'OPML', extensions: ['opml', 'xml'] }] })` and `readTextFile()`. |
| **`CapacitorPlatformAdapter`** (`src/platform/capacitorAdapter.ts` + Android native) | Writes file to `Directory.Cache` via `@capacitor/filesystem`. If `options.share` is `true`, invokes Android `Intent.ACTION_SEND` with a `FileProvider` URI (via a new `shareFile` method in `PdfBridgePlugin` or `@capacitor/share`). Otherwise writes to `Directory.Documents` and returns the path. | Launches hidden `<input type="file" accept=".opml,.xml,text/xml,application/xml">` or Android `ACTION_OPEN_DOCUMENT` returning UTF-8 file text. |
| **`BrowserFallbackAdapter`** (`src/platform/browserAdapter.ts`) | If `options.share` and `navigator.canShare({ files })` is supported, invokes `navigator.share({ files: [new File(...)] })`. Otherwise triggers a `Blob` download via `<a download>`. | Uses hidden `<input type="file" accept=".opml,.xml">` and reads via `file.text()`. |

### 2.4 Store & Batch Subscription Logic (`src/store/useRssStore.ts`)

Add `importSelectedFeeds(selected: ParsedOpmlFeed[]): Promise<ImportSummary>`:

- Filter out any `id` already present in `feeds`.
- Build new `Feed` records (`id`, `url`, `title`, `siteUrl`, `etag: undefined`, `lastModified: undefined`, `lastPolledAt: undefined`).
- Persist updated `feeds.json` in a single atomic write (`.tmp` + rename).
- For any re-subscribed feed IDs, emit `isDeleted: false` restore events if previously tombstoned, consistent with existing single-feed re-subscribe behavior.
- Update Zustand `feeds` state immediately so the UI reflects the new subscriptions.
- Trigger background polling for only the newly added feeds using existing `FEED_CONCURRENCY = 3` and return `{ addedCount, failedFeeds }`.

### 2.5 UI Components

- **`FeedManager.tsx`:** Add a compact **Import / Export OPML** toolbar section with:
  - `Export OPML` button (and `Share OPML` button on Android/Web Share capable runtimes), disabled when `feeds.length === 0`.
  - `Import OPML` button that calls `adapter.pickTextFile(['opml', 'xml'])`, parses the result, and opens `OpmlImportModal`.
- **`OpmlImportModal.tsx` (New Component):**
  - Header showing file name, total discovered feeds, and count of already-subscribed feeds.
  - Search input to filter feeds by title, URL, or folder.
  - `Select All New` / `Deselect All` action links.
  - Scrollable checklist grouped by folder (with `Uncategorized` last):
    - New feeds are pre-checked by default.
    - Already-subscribed feeds are shown checked and disabled with a `"Subscribed"` badge.
  - Primary CTA: `Subscribe Selected (N)` (disabled when `N === 0`), showing progress state while writing and kicking off background refresh.
  - Inline error banner if XML is invalid or 0 valid feeds were found.

---

## 3. Feature 2: Reading Dashboard & Actual Reading-Time Tracking

### 3.1 Architectural Design: Conflict-Free Session Log (`sessions/<deviceId>.ndjson`)

Do **not** store reading duration inside `state/<deviceId>.ndjson`:

- `state/<deviceId>.ndjson` uses LWW (Last-Write-Wins) per item and is periodically compacted to 1 line per `itemId`, which would overwrite concurrent Mac/Android reading times and erase per-day history.
- `pruneExpiredArticles()` deletes unsaved `articles/<id>.json` files after 90 days, which would leave historical dashboard entries without titles or metadata.

Instead, introduce a dedicated append-only session log directory in `<syncRoot>/`:

| Path | Format | Sync & Merge Semantics |
| --- | --- | --- |
| `sessions/<deviceId>.ndjson` (`mac.ndjson`, `android.ndjson`) | Append-only NDJSON (`ReadingSessionEvent`) | Conflict-free **G-Counter (Sum)** across devices; deduplicated by event `id` |

Update `.stignore` generation only if needed (temporary files `sessions/*.tmp` are already covered by `*.tmp`, and explicitly adding `sessions/*.tmp` keeps parity with `state/*.tmp`). Update `detectSyncConflicts()` and `useAppLifecycle` reload to include `sessions/`.

#### Event Schema (`ReadingSessionEvent`)

```ts
export interface ReadingSessionEvent {
  id: string;            // 16-char unique ID (timestamp + random hex) for idempotent dedupe
  ts: number;            // epoch ms when session slice was flushed
  date: string;          // local calendar date "YYYY-MM-DD" at flush time
  deviceId: string;      // 'mac' | 'android'
  itemId: string;        // Article.id or PDF partial SHA-256
  itemType: 'article' | 'pdf';
  title: string;         // snapshot so history remains readable after 90-day article pruning
  sourceName?: string;   // feed/source name or 'PDF'
  durationSec: number;   // integer active reading seconds (>= 5)
  startPct: number;      // 0..100 progress at slice start
  endPct: number;        // 0..100 progress at slice end
}
```

#### Log Loading, Folding & Optional Compaction (`src/services/sessionManager.ts`)

- **Loading:** Read all `sessions/*.ndjson` files sorted alphabetically using `parseNdjsonLines()` (ignoring blank lines and malformed/partial trailing lines from mid-Syncthing writes).
- **Deduplication:** Deduplicate events by `event.id` using a `Set<string>`.
- **Serialized Writes:** Maintain a per-device write queue (`enqueueDeviceSessionWrite`) identical in pattern to `enqueueDeviceStateWrite()`.
- **Compaction (`compactDeviceSessionLog`):**
  - Only compacts the local device's `sessions/<deviceId>.ndjson` when line count exceeds `1000` or triggered manually in Diagnostics.
  - Merges multiple slices sharing the exact same `(date, itemId)` into a single canonical event (`durationSec = sum`, `startPct = min`, `endPct = max`, `ts = max`, keeping latest `title`/`sourceName`), writing to `sessions/<deviceId>.ndjson.tmp` and atomically renaming.

### 3.2 Actual Reading-Time Engine (`src/hooks/useActiveReadingTimer.ts`)

This hook is mounted **exclusively** inside `ReaderView.tsx` and `PdfReaderView.tsx`. Navigating Inbox, Feeds, Saved, Archived, or Dashboard never logs reading time.

#### Gating Rules (1-second heartbeat)

A 1-second timer increments `activeSeconds` **only if all three conditions hold**:

1. **Visibility & Focus Gate:**
   - `document.visibilityState === 'visible'`
   - On desktop (`isDesktop === true`): `document.hasFocus() === true` (pauses immediately when switching to another macOS app/window).
   - On mobile (Capacitor): `appStateChange` `isActive === true` (pauses when backgrounded or screen locks).
2. **Active Engagement (Idle) Gate:**
   - Track `lastActivityTs`, updated (throttled to once per second) on:
     - Scroll container movement exceeding `10px`
     - `pointerdown`, `pointermove` (throttled), `touchstart`, `wheel`
     - `keydown` (`Space`, `ArrowDown`, `ArrowUp`, `PageDown`, `PageUp`, `ArrowLeft`, `ArrowRight`)
     - PDF page navigation or zoom changes
   - Define `IDLE_TIMEOUT_MS`:
     - **45,000 ms (45s)** for web articles (`ReaderView`)
     - **60,000 ms (60s)** for PDFs (`PdfReaderView`, accounting for denser pages)
   - If `Date.now() - lastActivityTs > IDLE_TIMEOUT_MS`, the timer pauses until the next user interaction.
3. **Minimum Threshold & Checkpointing:**
   - **Minimum Flush Threshold:** `MIN_SESSION_SEC = 5` seconds. Quick taps or accidental opens under 5 seconds are discarded.
   - **Periodic Checkpoint:** Every 60 accumulated active seconds, flush a `ReadingSessionEvent` slice to `sessions/<deviceId>.ndjson`, reset `activeSeconds = 0`, and advance `startPct = currentReadPercentage`. This caps crash/force-kill data loss at 60 seconds and splits reading across midnight into the correct calendar dates.
   - **Lifecycle Flushes:** Immediately flush remaining `activeSeconds >= 5` on `visibilitychange` (`hidden`), `window.blur` (desktop), Capacitor `appStateChange` (`!isActive`), Back button, and component unmount.

### 3.3 Dashboard Aggregation Selectors (`src/services/dashboardMetrics.ts`)

Pure, memoizable TypeScript functions over `(sessions, articles, pdfs, itemStates)` so they can be thoroughly unit-tested with Vitest:

- **`getMonthlyCalendarData(sessions, year, month)`:**
  - Groups sessions by `date` (`YYYY-MM-DD`) for the target month.
  - Computes per-day `totalDurationSec`, `uniqueItemsCount`, and intensity bucket (`0`: 0s, `1`: 1s–14m, `2`: 15m–44m, `3`: 45m–89m, `4`: 90m+).
- **`getDayDetail(sessions, itemStates, date)`:**
  - Aggregates all sessions on `date` by `itemId`:
    - `durationSec` (sum for that day)
    - `startPct` (min on that day), `endPct` (max on that day)
    - `currentPct` (latest from `itemStates[itemId]?.readPercentage ?? endPct`)
    - `isCompleted` (`>= 90%` for articles, `>= 95%` for PDFs)
    - `isAvailableLocally` (whether item still exists in `articles` or `pdfs`, or was pruned after 90 days)
  - Sorted by most recent `ts` descending.
- **`getMonthSummaryKpis(sessions, itemStates, year, month)`:**
  - `totalReadingSec`: sum of `durationSec` in selected month
  - `articlesCompletedCount` & `pdfsCompletedCount`: items crossing completion threshold (90% / 95%) with activity in the month
  - `activeDaysCount`: distinct dates in the month with `totalDurationSec > 0`
  - `currentStreakDays`: consecutive local calendar days ending today (or yesterday if no reading yet today) with `totalDurationSec > 0`
- **`getItemProgressList(sessions, articles, pdfs, itemStates, filter)`:**
  - Combines all tracked articles and PDFs that have `readPercentage > 0` or `totalDurationSec > 0`.
  - Supports filters: `status` (`All | In Progress | Completed`) and `type` (`All | Articles | PDFs`).
  - Returns `itemId`, `itemType`, `title`, `sourceName`, `readPercentage`, `totalDurationSec`, `lastReadAt`, and `isAvailableLocally`.

### 3.4 Dashboard UI (`src/components/DashboardView.tsx`)

Add a **Dashboard** tab to `src/App.tsx` navigation alongside `Inbox`, `In Progress`, `Saved`, `Archived`, and `Feeds`.

#### Layout & Interactions

- **Top KPI Strip (4 compact cards):**
  - **Time Read (Month):** Formatted as `Xh Ym` (or `Ym` when `< 1h`).
  - **Completed:** Total completed count with `Articles / PDFs` sub-label.
  - **Active Days:** `X / Y days` in the selected month.
  - **Current Streak:** `N days` consecutive reading streak.
- **Monthly Calendar View + Day Detail Split Panel** (2-column grid on desktop, stacked on mobile):
  - **Calendar Header:** `< Previous Month`, `Month YYYY`, `Next Month >` (disabled beyond current month), plus a `Today` jump button.
  - **7-Column Grid (Mon–Sun):** Each day cell displays the day number, compact reading duration (`25m`, `1h 10m`), a subtle dot/badge if items were completed, and a 4-level theme-aware intensity fill (light & dark mode). Today's cell has a distinct ring border; the selected day is highlighted.
  - **Day Detail Panel:** Shows the selected date's total time and a list of every article/PDF read that day:
    - Title, source/PDF badge, time spent that day (`14m`), progress delta (`12% -> 88%`), and a visual progress bar.
    - Clicking an available item opens it directly in `ReaderView` or `PdfReaderView`.
    - Pruned items render with a muted `"Pruned"` badge and are non-clickable.
- **Reading Progress List (All Articles & PDFs):**
  - Filter bar: `All | In Progress | Completed` and `All | Articles | PDFs`, plus search input.
  - Displays each item's title, type/source pill, current progress bar (`readPercentage%`), cumulative active reading time across all days, and last-read date.
  - Clicking an available item opens the corresponding reader.

---

## 4. Diagnostics, Lifecycle & Sync Integration

- **`useAppLifecycle.ts`:** Reload `sessions/*.ndjson` alongside `state/*.ndjson` on window `focus`, `visibilitychange`, and Capacitor `appStateChange`.
- **`detectSyncConflicts()`:** Include `sessions/` directory in `*.sync-conflict-*` conflict scanning.
- **Feeds Tab Diagnostics:** Display session log line count and add a `Compact Session Log` button next to `Compact State Log`.
- **Delete All Articles & Files:** Preserve `sessions/*.ndjson` by default so historical reading metrics are not wiped when clearing the inbox, with an explicit opt-in checkbox only if the user ever wants to reset reading history.

---

## 5. Implementation Roadmap & Testing Plan

### Phase 1: OPML Core & Platform Adapters
- Implement `src/services/opml.ts` (`serializeFeedsToOpml`, `parseOpml`).
- Add `exportTextFile` and `pickTextFile` to `PlatformAdapter` and all three adapters (`tauriAdapter.ts`, `capacitorAdapter.ts`, `browserAdapter.ts`), plus native Android share intent support.
- **Tests (`src/test/opml.test.ts`):** Roundtrip export/import, nested folder flattening, XML escaping, malformed XML handling, protocol filtering (`javascript:`, `file:` rejected), and duplicate/already-subscribed detection.

### Phase 2: OPML Selective Import UI
- Add `importSelectedFeeds()` to `useRssStore.ts`.
- Build `OpmlImportModal.tsx` and wire Export/Share/Import controls into `FeedManager.tsx`.
- **Tests (`src/test/opmlImportModal.test.tsx`):** Pre-selection of new feeds, disabling already-subscribed items, search filtering, and confirming only selected feeds are persisted.

### Phase 3: Session Log Storage & Active Reading Timer
- Implement `src/services/sessionManager.ts` (NDJSON append, dedupe, serialized queue, compaction) and wire into `useRssStore.ts` and `useAppLifecycle.ts`.
- Implement `src/hooks/useActiveReadingTimer.ts` and integrate into `ReaderView.tsx` and `PdfReaderView.tsx`.
- **Tests (`src/test/sessionManager.test.ts`, `src/test/activeReadingTimer.test.ts`):** Fake-timer Vitest tests verifying timer pauses on `visibilityState = hidden`, `window.blur`, and after 45s/60s idle; discards `< 5s` sessions; flushes at 60s checkpoints; and deduplicates/sums across `mac.ndjson` + `android.ndjson`.

### Phase 4: Dashboard UI & Aggregation
- Implement `src/services/dashboardMetrics.ts` and `src/components/DashboardView.tsx`.
- Add the `Dashboard` tab to `src/App.tsx` and update Android hardware back button handling to return from Dashboard to Inbox cleanly.
- **Tests (`src/test/dashboardMetrics.test.ts`, `src/test/dashboardView.test.tsx`):** Month boundary bucketing, streak calculation, progress delta computation, pruned-item fallback rendering, and clicking a day cell to inspect item breakdown.