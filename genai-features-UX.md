### 1. Frictionless Capture (Getting Content In)

* **Android Share Sheet Integration (Capacitor):** Register an Android Intent filter so tapping **Share → Your App** from Chrome, X, or Slack saves an article URL or imports a `.pdf` directly into your Syncthing folder without opening the Feeds Manager.
* **macOS Quick-Add Shortcut (Tauri):** Bind a global hotkey (e.g., `Cmd+Shift+S`) that reads the URL from your clipboard, fetches it via Readability, and drops it into your reading list in the background.
* **OPML Import & Export:** One-click import/export of `feeds.json` in standard OPML format so you can migrate subscriptions in or out of other RSS readers.

### 2. Reading Ergonomics (Articles & PDFs)

* **Reading Time & Time Remaining:** Compute word count on ingest to show `"12 min read"` on cards and `"4 min left"` in the **In Progress** queue—handy for picking a quick blog post vs. a deep dive.
* **Table of Contents (TOC) Drawer:** Auto-generate a jumpable outline from `<h1>–<h3>` tags for long technical blogs and from `pdf.getOutline()` for PDF books and papers.
* **Typography & Theme Controls:** Per-device settings (stored in `localStorage`, not synced) for font family (sans/serif/mono), font size, line height, content width, and themes (Light, Sepia, AMOLED Black for Android).
* **PDF Dark Mode & Margin Trimming:** A one-tap CSS dark-mode filter (`invert(0.9) hue-rotate(180deg)`) for late-night PDF reading, plus an optional margin-crop toggle that zooms past wide white margins on academic papers so text is legible on a phone screen.
* **Offline Image Caching:** Download and rewrite `<img>` tags for saved articles into `articles/assets/<id>/` so architecture diagrams and charts still render when you're completely offline.

### 3. Active Reading & Knowledge Retention

* **Highlights & Notes:** Select text in articles or PDFs to save highlights and short notes into your device-sharded NDJSON log (or a `notes/<itemId>.json` file), with a one-click **Export to Markdown** button.
* **Instant Local Full-Text Search:** Index article titles, authors, summaries, and PDF filenames in memory on startup using a lightweight library like `MiniSearch` (zero server needed, `< 5ms` queries).
* **Custom Tags:** Lightweight tagging (`#systems`, `#ml`, `#weekend`) synced via `state/<device>.ndjson` to group related articles and PDFs across different feeds.

### 4. Navigation & Queue Management

* **Keyboard-First Controls (Tauri Desktop):** Vim/Gmail-style shortcuts (`j`/`k` to move through the list, `Enter` to open, `s` to save, `e` to archive, `x` for not interested, `/` to focus search).
* **Swipe Gestures (Android):** Configurable swipe-right (Save) and swipe-left (Archive / Not Interested) on article cards for fast one-handed triage.
* **Length-Based Quick Filters:** Add a duration pill (`< 5 min`, `5–15 min`, `Long`) to your `FilterBar` alongside Source, Author, and Type.
* **Auto-Archive on Finish:** Optional toggle to automatically archive RSS articles once `readPercentage >= 95%`, keeping your Inbox clean without manual clicks.
* **RSS Feed Health Indicator:** Show a subtle warning icon in Feeds Manager if a feed has returned HTTP errors (404/410/timeout) for 3+ consecutive polls.

Which of these would give you the biggest day-to-day win first—I can write a concrete implementation plan for any subset of them.