 Here are the commands to run/test on macOS and Android and inspect the flat-file storage (per
  syncthing-updated-spec-doc.md, there is no SQL/NoSQL database—feeds, articles, and reading progress are stored as
  JSON/NDJSON files).
  ──────
  1. Automated Tests & Build

    # Run all Vitest unit + UI tests
    npm test

    # Type-check and build production bundle (dist/)
    npm run build
  ──────
  2. Run & Test on macOS (Tauri v2)

    # Launch the native macOS Tauri app in dev mode (starts Vite on :1420)
    npm run tauri dev

    # Optional: build a standalone macOS .app / .dmg bundle
    npm run tauri build

  What to verify in the app:
  1. Go to the Feeds tab, add https://arpitbhayani.me/rss.xml or https://tdd.cat/rss.xml (or click the quick-add buttons),
  and confirm Syncthing Storage Folder shows ~/Sync/rss-sync (or set a custom path).
  2. Switch to Inbox, open an article in Reader View, scroll down for >1 second, and tap Save / Archive / Not Interested.
  ──────
  3. Run & Test on Android (Capacitor)
  Config in capacitor.config.ts and android/app/build.gradle uses application ID com.rssreader.app.
    # Build web assets and sync into android/
    npm run cap:sync

    # Run directly on a connected Android device or emulator
    npx cap run android

    # Or open in Android Studio to run/debug
    npx cap open android
  Or build & install the debug APK directly via Gradle:
    npm run cap:sync
    cd android && ./gradlew installDebug && cd ..
    adb shell monkey -p com.rssreader.app -c android.intent.category.LAUNCHER 1

  (Optional) Stream Android WebView/Capacitor logs while testing:
    adb logcat | grep -iE "Capacitor|chromium|rssreader"
  ──────
  4. Inspect Stored Files & Reading Progress

  On macOS (~/Sync/rss-sync from src/platform/tauriAdapter.ts)

    # List feeds, articles, and state logs
    ls -la ~/Sync/rss-sync ~/Sync/rss-sync/articles ~/Sync/rss-sync/state

    # View subscribed feeds (ETags, lastModified, lastPolledAt)
    python3 -m json.tool ~/Sync/rss-sync/feeds.json

    # Count fetched immutable articles and inspect one
    ls ~/Sync/rss-sync/articles | wc -l
    python3 -m json.tool "$(ls ~/Sync/rss-sync/articles/*.json | head -n 1)"

    # Inspect reading progress & Save/Archive/Not Interested events (append-only NDJSON)
    cat ~/Sync/rss-sync/state/mac.ndjson
    cat ~/Sync/rss-sync/state/android.ndjson 2>/dev/null || true
    
    # Live-tail reading progress as you scroll in Reader View
    tail -f ~/Sync/rss-sync/state/mac.ndjson
  On Android (/sdcard/Documents/rss-sync from src/platform/capacitorAdapter.ts)

    # List sync directory, articles, and state logs on the device
    adb shell ls -la /sdcard/Documents/rss-sync /sdcard/Documents/rss-sync/articles /sdcard/Documents/rss-sync/state

    # View subscribed feeds
    adb shell cat /sdcard/Documents/rss-sync/feeds.json

    # View reading progress & triage events written by Android
    adb shell cat /sdcard/Documents/rss-sync/state/android.ndjson

    # Live-tail reading progress while scrolling on Android
    adb shell "tail -f /sdcard/Documents/rss-sync/state/android.ndjson"

  In Browser Dev Mode (npm run dev)

  When running outside Tauri/Capacitor, src/platform/browserAdapter.ts stores files in localStorage under the rss_sync_vfs:
  prefix. In Browser DevTools Console:

    // List all virtual files
    Object.keys(localStorage).filter((k) => k.startsWith('rss_sync_vfs:'))

    // Inspect feeds and reading-progress log
    JSON.parse(localStorage.getItem('rss_sync_vfs:feeds.json'))
    console.log(localStorage.getItem('rss_sync_vfs:state/mac.ndjson'))
