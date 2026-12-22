# CI/CD, Syncthing Build Distribution, and Self-Update Plan

This document outlines the architecture and implementation plan for automating **macOS (Tauri)** and **Android (Capacitor)** builds via CI/CD, distributing them from the laptop to the phone over Syncthing, enabling in-app update checks and installation on both platforms, and retaining previous builds for 7 days before automatic purge.

---

## 1. Syncthing Folder Layout (`updates/`)

Reuse the existing Syncthing sync root (`~/Sync/rss-sync` on macOS via `src/platform/tauriAdapter.ts`, `Documents/rss-sync` on Android via `src/platform/capacitorAdapter.ts`):

```text
rss-sync/
└── updates/
    ├── android/
    │   ├── manifest.json
    │   ├── rss-reader-0.1.0-b41.apk
    │   └── rss-reader-0.1.0-b42.apk
    └── macos/
        ├── manifest.json
        ├── Personal-RSS-Reader-0.1.0-b41-aarch64.app.tar.gz
        └── Personal-RSS-Reader-0.1.0-b42-aarch64.app.tar.gz
```

### Design Rules
- **Per-platform manifests** (`updates/android/manifest.json` and `updates/macos/manifest.json`) prevent macOS and Android build jobs from racing on the same file and generating `.sync-conflict-*` copies.
- **Atomic writes**: Write binaries and `manifest.json` to `*.tmp` first (already ignored by `DEFAULT_STIGNORE_CONTENT` in `src/services/stateManager.ts`) and rename atomically so Syncthing never syncs partially written artifacts.
- **Optional Android `.stignore`**: Add `updates/macos` to the phone's device-local `.stignore` so Android does not download macOS `.app.tar.gz` bundles, while keeping both `updates/android/` and `updates/macos/` on the laptop so Syncthing pushes Android APKs to the phone.

### Manifest Schema (`updates/<platform>/manifest.json`)
```json
{
  "platform": "android",
  "latestBuildNumber": 42,
  "builds": [
    {
      "version": "0.1.0",
      "buildNumber": 42,
      "fileName": "rss-reader-0.1.0-b42.apk",
      "sha256": "<hex>",
      "sizeBytes": 18432100,
      "createdAt": 1797000000000,
      "commitSha": "052d90d"
    }
  ]
}
```

---

## 2. CI/CD Pipeline (GitHub Actions → Laptop Syncthing Folder)

### A. GitHub Actions Workflow (`.github/workflows/build-release.yml`)
Trigger on push to `main` and manual `workflow_dispatch`, using `github.run_number` as the monotonic `buildNumber` / Android `versionCode`:

1. **`test` (`ubuntu-latest`)**
   - Run `npm ci`, `npm test`, and `npm run build`.
   - Optionally run `pytest` inside `paper-extractor/`.
2. **`build-android` (`ubuntu-latest`, needs `test`)**
   - Setup Java 17/21 and Android SDK.
   - Run `npm run build && npx cap sync android`.
   - Pass `VERSION_CODE=${{ github.run_number }}` and `VERSION_NAME=0.1.${{ github.run_number }}` into `android/app/build.gradle` (replacing the static `versionCode 1` / `versionName "1.0"`).
   - Decode a persistent release keystore from GitHub Secrets (`ANDROID_KEYSTORE_BASE64`, `KEYSTORE_PASSWORD`, `KEY_ALIAS`, `KEY_PASSWORD`) and run `./gradlew assembleRelease`.
     > **Important:** Every build must be signed with the **same release keystore**, otherwise Android rejects in-place upgrades (`INSTALL_FAILED_UPDATE_INCOMPATIBLE`).
   - Compute SHA-256 and upload the signed APK + metadata JSON.
3. **`build-macos` (`macos-14` Apple Silicon, needs `test`)**
   - Setup Rust toolchain + Cargo cache + `npm ci`.
   - Inject build metadata and run `npm run tauri build` (per `src-tauri/tauri.conf.json`).
   - Sign with a consistent certificate (Apple Developer ID or a persistent local/self-signed cert) so macOS preserves app permissions across swaps.
   - Package `Personal-RSS-Reader-<version>-b<run_number>-aarch64.app.tar.gz`, compute SHA-256, and upload.
4. **`publish-release`**
   - Publish a GitHub Release (e.g., `build-<run_number>`) containing both platform binaries and SHA-256 checksums.

### B. Delivering CI Builds to the Laptop (`~/Sync/rss-sync/updates/`)
Because cloud GitHub runners cannot write directly to the laptop's local filesystem, choose one of:

- **Option 1 (Recommended — Laptop `launchd` Sync Script):**
  - Run a lightweight script on macOS via `launchd` (e.g., every 5–10 minutes or on demand) that checks GitHub Releases via `gh release list` / `gh release download` for any `build-*` release not yet recorded in `updates/*/manifest.json`.
  - Verify SHA-256, write artifacts and updated manifests into `~/Sync/rss-sync/updates/{android,macos}/` using `.tmp` + atomic rename, and run the 7-day purge.
  - Syncthing automatically mirrors `updates/android/` from the laptop to the phone.
- **Option 2 (Self-Hosted macOS Runner):**
  - Run a self-hosted GitHub Actions runner on the laptop (or build macOS locally while pulling only the Android APK from GitHub Releases) and write directly into `~/Sync/rss-sync/updates/`.

---

## 3. In-App Update Checker & Verification

### A. Build Identity
- Embed `APP_VERSION` and `BUILD_NUMBER` at compile time (e.g., via Vite `define` / `import.meta.env.VITE_BUILD_NUMBER`) and read native package info from Tauri / Capacitor so the running app knows its currently installed `buildNumber`.

### B. Update Service (`src/services/appUpdater.ts`)
- Check `updates/<platform>/manifest.json` on startup (after `hydrateStoreFromDisk` in `src/services/stateManager.ts`), on app foreground resume, and via a manual **"Check for Updates"** action.
- Before marking any build as ready to install:
  1. Confirm the target file exists in `updates/<platform>/` (ignoring `.syncthing.*.tmp`, `*.tmp`, and `.sync-conflict-*`).
  2. Verify file size and **SHA-256 checksum** match the manifest entry so partially synced Syncthing transfers are never installed.
- Compare `latestBuildNumber > installedBuildNumber` to surface an update banner (**"Update available (Build #42) — Install"**), while listing all valid builds in `manifest.json` under a **"Builds & Rollback"** section so previous builds can be reinstalled.

---

## 4. Platform Installers

### A. Android (`android/` + `src/platform/capacitorAdapter.ts`)
1. **Permissions & `FileProvider`**:
   - Add `<uses-permission android:name="android.permission.REQUEST_INSTALL_PACKAGES" />` to `android/app/src/main/AndroidManifest.xml`.
   - Ensure `android/app/src/main/res/xml/file_paths.xml` covers `Documents/rss-sync/updates/android/` (`<external-path ... path="." />` is already configured).
2. **Native Bridge (`AppUpdatePlugin.java` or `PdfBridgePlugin.java`)**:
   - `canRequestPackageInstalls()`: check `PackageManager.canRequestPackageInstalls()`; if false, launch `Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES` so the user grants "Install unknown apps" once.
   - `installApk(relativePath)`: resolve the APK inside the Syncthing directory, obtain a `content://` URI via `FileProvider.getUriForFile`, and fire `Intent(Intent.ACTION_VIEW)` with `application/vnd.android.package-archive` and `FLAG_GRANT_READ_URI_PERMISSION | FLAG_ACTIVITY_NEW_TASK`.
   - *Downgrade note*: Android does not allow installing an older `versionCode` over a newer installed version in place. If the user selects an older build to reinstall on Android, prompt them to uninstall the current version first (or launch `ACTION_DELETE` before installing).

### B. macOS (`src-tauri/src/lib.rs` + `src/platform/tauriAdapter.ts`)
1. **Tauri Command `install_macos_update(relative_path)`**:
   - Verify the `.app.tar.gz` SHA-256 in Rust against `manifest.json`.
   - Extract the `.app` bundle into a staging directory (e.g., `$TMPDIR/rss-reader-update/`).
   - Resolve the running `.app` bundle path from `std::env::current_exe()` (walking up to `*.app`, typically `/Applications/Personal RSS Reader.app`).
   - Spawn a detached `/bin/sh` helper that waits for the current PID to exit, swaps the bundle (`rm -rf "$TARGET_APP.prev" && mv "$TARGET_APP" "$TARGET_APP.prev" && mv "$STAGED_APP" "$TARGET_APP"` and removes `.prev` on success), and relaunches via `open -n "$TARGET_APP"`; then call `app.exit(0)`.
   - Keep shell execution strictly scoped inside this Rust command rather than exposing generic shell permissions in `src-tauri/capabilities/default.json`.
   - Unlike Android, macOS can install both newer and older retained builds directly.

---

## 5. Retaining Previous Builds & 7-Day Purge Policy

Follow the same macOS-authoritative retention pattern used by `pruneExpiredArticles` in `src/services/stateManager.ts`:

1. **Retention Window**: `7 * 24 * 60 * 60 * 1000` ms (7 days).
2. **Retention & Safety Rules**:
   - Keep all builds in `updates/<platform>/` until `now - build.createdAt >= 7 days`.
   - **Never purge the current `latestBuildNumber`**, even if more than 7 days have elapsed without a new build.
   - Optionally retain at least the most recent previous build (`builds.length <= 2`) if desired so at least one rollback build is always available.
3. **Single-Writer Execution (macOS only)**:
   - Run `pruneExpiredBuilds` only on macOS (`deviceId === 'mac'`)—both in the laptop CI-pull script after publishing a new build and/or inside `runSyncMaintenance` in `src/services/stateManager.ts` (throttled to once per 24 hours via `PRUNE_INTERVAL_MS`).
   - Update `updates/{android,macos}/manifest.json` atomically via `.tmp` + rename, then delete expired `.apk` / `.app.tar.gz` files (plus unreferenced non-tmp orphan files older than 7 days).
   - Syncthing automatically propagates `updates/android/manifest.json` updates and APK deletions from the laptop to the phone.

---

## 6. Suggested Implementation Order

1. **CI & Versioning**: Parameterize `versionCode` / `versionName` in `android/app/build.gradle`, configure release keystore secrets, add `.github/workflows/build-release.yml`, and set up the laptop `launchd` sync script.
2. **Manifest & Update Checker**: Add `src/services/appUpdater.ts` (manifest parsing, SHA-256 verification, build history UI in `FeedManager` / header banner).
3. **Native Installers**: Implement Android `REQUEST_INSTALL_PACKAGES` + `FileProvider` APK installer and macOS `install_macos_update` Tauri command.
4. **7-Day Purge & Tests**: Wire `pruneExpiredBuilds` into `runSyncMaintenance` on macOS and add Vitest tests covering manifest verification, latest-build preservation, and 7-day purge boundaries.
