## Milestone 2 Plan: In Progress, Desktop Autoscroll, and Source/Author Filtering

All three features build directly on the existing Syncthing file schema (`feeds.json`, `articles/<id>.json`, and device-sharded `state/*.ndjson`) with **zero changes to the on-disk file format**.

---

### 1. "In Progress" Section

**Inclusion Criteria & Sorting**

* **Predicate:** Include an article when:
* `readPercentage > 0 && readPercentage < 90` (using `< 90` avoids stranding articles whose footer/comments occupy the bottom 10% of the page).
* `!isArchived && !isNotInterested`.
* Keep `isSaved` orthogonal—a saved article that is partially read should appear in both **In Progress** and **Saved**.


* **Sort Order:** Sort by `state.updatedAt DESC` (most recently read first) rather than `article.publishedAt DESC`, so it behaves like a "Continue Reading" queue.

**Implementation Steps**

1. **Navigation:** Add `'in_progress'` to the primary view enum (`'inbox' | 'in_progress' | 'saved' | 'archived' | 'feeds'`) in the Tauri sidebar and Capacitor bottom nav, displaying a live count badge.
2. **Selector:** Add a derived selector over your folded in-memory `articles` + `articleStates` maps:
```ts
const inProgressArticles = useMemo(() => {
  return articles
    .filter((a) => {
      const s = statesById.get(a.id);
      return s && s.readPercentage > 0 && s.readPercentage < 90 && !s.isArchived && !s.isNotInterested;
    })
    .sort((a, b) => (statesById.get(b.id)!.updatedAt) - (statesById.get(a.id)!.updatedAt));
}, [articles, statesById]);

```


3. **Card UI:** Render a thin bottom progress bar and a `42%` badge on each article card in this section.

---

### 2. Autoscroll to Last Read Position (Tauri Desktop Only)

Because `readPercentage` is already synced via `state/mac.ndjson` and `state/android.ndjson`, desktop autoscroll requires no new persisted fields—only a platform guard and lightweight protection against image reflow.

**Platform Guard**

* Gate the hook strictly on the desktop adapter (`platform.isDesktop` / `'__TAURI_INTERNALS__' in window`). On Capacitor/Android, the hook is a no-op for now.

**Core Logic (`useRestoreScroll.ts`)**

1. **Compute Target Offset:** When `ReaderView` mounts with `initialPct > 0 && initialPct < 100`, compute:
```ts
const targetY = Math.max(0, (initialPct / 100) * el.scrollHeight - window.innerHeight);

```


2. **Instant Jump (No Smooth Animation):** Call `window.scrollTo({ top: targetY, behavior: 'instant' })` inside `requestAnimationFrame` after the sanitized HTML renders. Avoid `behavior: 'smooth'` so the scroll doesn't trigger intermediate tracker events or feel sluggish.
3. **Handle Image Reflow Without Fighting the User:** RSS articles often contain images without explicit `height` attributes, causing `el.scrollHeight` to grow as images load.
* Attach a `ResizeObserver` on the article container for **1.5 seconds** post-mount to re-apply `targetY` whenever `scrollHeight` increases.
* Immediately disconnect the observer on the first `wheel`, `keydown`, or `pointerdown` event so the app never yanks the viewport away once you start scrolling.


4. **Prevent Tracker Feedback Loop:** Pass an `isRestoringRef` flag into `useReadTracker` (or delay attaching the scroll listener by one animation frame after the initial jump) so the mount-time jump doesn't append redundant lines to `state/mac.ndjson`.

```ts
export function useRestoreScroll(
  ref: RefObject<HTMLElement | null>,
  initialPct: number,
  enabled: boolean
) {
  useEffect(() => {
    if (!enabled || initialPct <= 0 || initialPct >= 100) return;
    const el = ref.current;
    if (!el) return;

    const scrollToPct = () => {
      const targetY = Math.max(0, (initialPct / 100) * el.scrollHeight - window.innerHeight);
      window.scrollTo({ top: targetY, behavior: 'instant' });
    };

    const rafId = requestAnimationFrame(scrollToPct);
    const observer = new ResizeObserver(scrollToPct);
    observer.observe(el);

    const stop = () => observer.disconnect();
    const timer = window.setTimeout(stop, 1500);

    window.addEventListener('wheel', stop, { passive: true, once: true });
    window.addEventListener('pointerdown', stop, { passive: true, once: true });
    window.addEventListener('keydown', stop, { once: true });

    return () => {
      cancelAnimationFrame(rafId);
      clearTimeout(timer);
      observer.disconnect();
      window.removeEventListener('wheel', stop);
      window.removeEventListener('pointerdown', stop);
      window.removeEventListener('keydown', stop);
    };
  }, [ref, initialPct, enabled]);
}

```

---

### 3. Filter by Author / Publication / Source

**Data Normalization (At RSS Parse Time)**

* **Publication / Source:** Mapped reliably via `article.feedId` → `feeds.json` (`feed.title`).
* **Author:** RSS feeds frequently omit `<author>` or format it inconsistently (e.g., `noreply@substack.com (Jane Doe)`). During ingestion, normalize `author` by stripping email wrappers and trimming whitespace; if empty, leave it `undefined` and fall back to `feed.title` only for display, keeping the filter facet clean.

**Filter State & Composition**

* Keep filter state ephemeral in React/Zustand (no need to write UI filter selections to Syncthing):
```ts
interface ViewFilter {
  feedIds: Set<string>;   // Publication / Source IDs
  authors: Set<string>;   // Normalized author strings
}

```


* Apply the filter **after** the active section filter (`Inbox`, `In Progress`, `Saved`, `Archived`) so the same filter bar works across every view:
* Multiple selections within the same facet use **OR** (e.g., *Arpit Bhayani* OR *TDD Cat*).
* Selections across facets use **AND** (Source matches AND Author matches).
* Derive the available dropdown options dynamically from the current section's articles, displaying item counts next to each source/author.



**UI Integration**

* Add a compact `FilterBar` component above `ArticleList` with:
1. **Source dropdown** (multi-select checkboxes populated from `feeds.json`).
2. **Author dropdown** (multi-select with a quick text filter input for when you have many guest authors).
3. **Active filter chips + "Clear all"** button when any filter is active.


* Make the source name and author name on each `ArticleCard` clickable to immediately toggle that filter.

---

### Updated Milestone 2 Checklist

1. Scaffold React + Vite + TypeScript + Tailwind + `DOMPurify` with `PlatformAdapter` (`Tauri` vs `Capacitor`).
2. Implement `feeds.json` / `articles/*.json` loader and `state/*.ndjson` reader + LWW folder.
3. Build views: **Inbox**, **In Progress** (sorted by `updatedAt DESC`), **Saved**, **Archived**, and **Feeds Manager**.
4. Build `FilterBar` (Source + Author multi-select) composed across all article list views.
5. Build sanitized `ReaderView`, `useReadTracker`, action buttons (`Save`, `Archive`, `Not Interested`), and Tauri-only `useRestoreScroll`.

Would you like me to update `spec-doc.md` with these Milestone 2 additions?