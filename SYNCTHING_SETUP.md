# Syncthing P2P Setup & Verification Guide (Milestone 3)

This guide walks through configuring peer-to-peer synchronization between **macOS (Tauri v2)** and **Android (Capacitor)** using Syncthing, and verifying conflict-free offline edits, `.ndjson` log compaction, and 90-day article retention pruning.

---

## 1. Directory Layout & Ignore Rules

Both devices share a single folder (`rss-sync/`) with strict per-device write ownership so two devices never mutate the same state log:

```text
rss-sync/
├── .stignore                   # Local-only ignore patterns (not synced by Syncthing)
├── feeds.json                  # Subscribed feed URLs & conditional GET metadata
├── articles/
│   └── <article_id>.json       # Immutable article JSON (RSS items & saved URLs)
├── state/
│   ├── mac.ndjson              # Append-only log; ONLY macOS writes here
│   └── android.ndjson          # Append-only log; ONLY Android writes here
└── clusters.json               # Written ONLY by macOS; Android reads passively
```

### Default `.stignore`

The app automatically initializes `rss-sync/.stignore` on startup if it does not exist:

```gitignore
# Local-only temporary compaction files & OS/Mac caches
*.tmp
state/*.tmp
embeddings.json
embeddings.*
.DS_Store
Thumbs.db
```

> **Note:** Syncthing intentionally does **not** synchronize `.stignore` between peers. Running the app once on each device creates `.stignore` locally, or you can copy it manually.

---

## 2. Configure Syncthing on macOS

1. **Install & start Syncthing:**
   ```bash
   brew install syncthing
   brew services start syncthing
   ```
2. **Create the shared folder:**
   ```bash
   mkdir -p ~/Sync/rss-sync
   ```
3. **Open the Syncthing Web UI** (`http://127.0.0.1:8384`):
   - Click **Add Folder**.
   - **Folder Label:** `RSS Sync`
   - **Folder ID:** `rss-sync`
   - **Folder Path:** `~/Sync/rss-sync`
   - Under **File Versioning** (optional): **Simple File Versioning** or **No File Versioning**.
4. **Launch the macOS Tauri app** (`npm run tauri dev` or installed `.app`) and open **Feeds → Syncthing Storage Folder** to confirm **Active root** resolves to `/Users/<you>/Sync/rss-sync`.

---

## 3. Configure Syncthing on Android

1. **Install Syncthing on Android** (e.g., Syncthing-Fork from F-Droid or Play Store).
2. **Grant storage access:**
   - Grant Syncthing **All files access** (`MANAGE_EXTERNAL_STORAGE`) so it can read/write `/storage/emulated/0/Documents/rss-sync`.
   - When opening the Personal RSS Reader Android app (`com.rssreader.app`), tap **"Grant Storage Access"** in the top banner (or in **Feeds → Syncthing Storage Folder**) to enable **All files access** (`Settings → Apps → Personal RSS Reader → Special app access → All files access`). Without this on Android 11+, Android Scoped Storage blocks writing to files created by Syncthing (`FILE_NOTCREATED`).
3. **Pair devices in Syncthing:**
   - On macOS Syncthing UI → **Actions → Show ID** (QR code).
   - On Android Syncthing → **Devices → +** and scan the QR code; accept the pairing prompt on macOS.
4. **Accept the `rss-sync` folder on Android:**
   - When macOS shares `rss-sync`, accept it on Android and set **Folder Path** to:
     ```text
     /storage/emulated/0/Documents/rss-sync
     ```
     (displayed in Android file pickers as `Documents/rss-sync`).
5. **Confirm inside the Android app:**
   - Open **Feeds → Syncthing Storage Folder → Folder Roundtrip Diagnostics → Run File Roundtrip Test**.
   - Confirm `deviceId` is `android`, all steps (`getSyncRoot`, `writeTextFile`, `appendTextFile`, `readTextFile`, `listDir`, `renameFile`, `deleteFile`) pass, and `0 sync conflicts` is reported.

---

## 4. Verify Offline Edits & Reconnect Folding

1. **Seed shared data online:**
   - Subscribe to a feed on macOS (e.g., `https://arpitbhayani.me/rss.xml`) or save a standalone URL.
   - Wait a few seconds for Syncthing to sync `feeds.json` and `articles/*.json` to Android.
   - Refresh/foreground the Android app and confirm the same articles appear in **Inbox**.
2. **Go offline on both devices** (e.g., Airplane Mode on Android, pause Syncthing or disable Wi-Fi on macOS):
   - On **macOS**: open Article A, scroll to ~60%, and mark **Save**. Open Article B and scroll to ~30%.
   - On **Android**: open Article A, scroll to ~25%, and mark **Archive**. Open Article B and scroll to ~80%.
3. **Inspect separate append-only logs before reconnecting:**
   - macOS wrote only to `~/Sync/rss-sync/state/mac.ndjson`.
   - Android wrote only to `/sdcard/Documents/rss-sync/state/android.ndjson`.
4. **Reconnect & sync:**
   - Re-enable networking / resume Syncthing.
   - Refocus both apps (triggers `useAppLifecycle` → `reloadStateAndMetadataFromDisk`).
   - **Expected folded state on both devices:**
     - **Article A:** `readPercentage` is **60%** (monotonic max across devices), `isSaved` is **true** (from Mac), `isArchived` is **true** (from Android), and **0 `*.sync-conflict-*` files** exist in `rss-sync/`.
     - **Article B:** `readPercentage` is **80%** (monotonic max from Android).

---

## 5. Log Compaction & 90-Day Retention Pruning

- **NDJSON Log Compaction:**
  - Automatically runs on startup or when a device's own `state/<device_id>.ndjson` exceeds **500 lines** (or once every **7 days**).
  - Folds only that device's own events into one canonical line per `articleId` (preserving exact per-field LWW timestamps), writes `state/<device_id>.ndjson.tmp`, and atomically renames it over `state/<device_id>.ndjson`.
  - Can also be triggered manually via **Feeds → Syncthing Storage Folder → Folder Roundtrip Diagnostics → Compact State Log**.
- **90-Day Retention Pruning (macOS only):**
  - Runs on macOS startup at most once per day.
  - Deletes `articles/<id>.json` files older than **90 days** where the folded state across all devices has `isSaved === false`.
  - Articles with `isSaved: true` (including manually saved standalone URLs) are preserved until explicitly unsaved.
  - Syncthing automatically propagates article deletions from macOS to Android.
