# Implementation Plan: Mac-Only Research Paper Extraction Engine (MinerU)

## 1. Overview & Goals

### Problem Statement

Reading two-column academic and research paper PDFs on mobile screens (Android) requires constant zooming and panning. Pure client-side geometric extraction (`pdfjs-dist`) struggles with scanned PDFs, complex LaTeX equations, multi-column tables, and broken font encodings.

### Solution

Build a **Mac-only Python extraction daemon** powered by **MinerU 4.x** (`mineru>=4.0,<5`) that integrates asynchronously with the existing local-first Syncthing architecture:

1. **Upload from Any Device:** Users pick a PDF on Android (Capacitor), macOS (Tauri), or Web. The app writes the PDF and a small metadata sidecar into `<syncRoot>/paper_inbox/`.
2. **Asynchronous Mac Processing:** Syncthing syncs the queued PDF to the 2020 M1 MacBook (16 GB RAM). A background Python service (`watchdog` + local-only FastAPI) detects new files and processes them **one at a time** in isolated MinerU subprocesses.
3. **Standard Inbox Delivery:** Extracted Markdown is converted to sanitized semantic HTML and written to `<syncRoot>/articles/<id>.json`, alongside a CRDT state event in `<syncRoot>/state/mac-mineru.ndjson`.
4. **Automatic Sync Back to Phone:** Syncthing syncs the lightweight JSON article back to Android, where it appears at the top of the **Inbox** under `Source -> Research Papers` and inherits `ReaderView`, `useReadTracker`, `useActiveReadingTimer`, `FilterBar`, the Reading Dashboard, and macOS semantic clustering.

---

## 2. Hardware Constraints & Memory Strategy (2020 M1 MacBook, 16 GB RAM)

With macOS and everyday apps consuming ~5–7 GB of unified memory, the extraction engine must stay within a **~6–8 GB peak RAM budget** and avoid colliding with the Tauri app's on-device `bge-base-en-v1.5` semantic clustering.

### 2.1 MinerU 4.x Tier Selection

| Tier | Engine Behavior | Peak RAM (M1) | Recommended Use Case |
| --- | --- | --- | --- |
| **`flash`** *(Default)* | Native PDF extraction with automatic layout fallback on hard pages | ~1–2 GB | Digital arXiv / LaTeX / Word papers |
| **`basic`** | Lightweight ONNX layout + OCR models (~840 MB weights) | ~2–4 GB | Two-column papers with messy fonts or light scans |
| **`standard`** | Compact ~1.2B VLM (MLX / GGUF accelerated) | ~5–8 GB | Dense math, complex tables, or degraded scans (e.g., 1978 `time-clocks.pdf`) |
| **`advanced`** | Large VLM stack | >10 GB | **Disabled** (exceeds safe 16 GB unified memory headroom) |

### 2.2 Mandatory M1 Safeguards

* **Strict Serial Queue (`concurrency = 1`):** Never parse two PDFs simultaneously.
* **Subprocess Isolation:** Run `mineru-kit parse` as a short-lived child subprocess per job rather than keeping ML models loaded in the long-running Python daemon. macOS immediately reclaims 100% of Metal/MPS/MLX memory when each job exits.
* **Long-PDF Page Chunking:** For PDFs exceeding `25` pages, split into `15`-page temporary chunks via `pypdf`, parse each chunk sequentially, and concatenate the Markdown outputs to keep peak memory flat.
* **Background Priority:** Run the daemon under macOS `launchd` with `Nice: 10` and `ProcessType: Background` to prevent thermal throttling or UI lag during active desktop use.
* **File Size Guard:** Enforce a `50 MiB` maximum PDF size on upload to avoid unnecessary Syncthing traffic and memory spikes.

---

## 3. Syncthing Folder Layout & Data Model

Zero breaking changes to the existing `Article` schema or CRDT sync model.

### 3.1 New Queue Directory (`<syncRoot>/paper_inbox/`)

```text
<syncRoot>/
├── articles/
│   └── <articleId>.json          # Final extracted article (synced to all devices)
├── state/
│   ├── <deviceId>.ndjson         # Existing per-device state logs
│   └── mac-mineru.ndjson         # Dedicated CRDT log for the Python extractor
└── paper_inbox/
    ├── <partialHash>.pdf         # Queued PDF (written atomically via .tmp rename)
    ├── <partialHash>.meta.json   # { originalName, tier, uploadedAt, sourceDevice }
    ├── processed/                # Archived PDFs after successful extraction
    └── failed/                   # Rejected/corrupted PDFs + <partialHash>.error.json
```

> **Optional `.stignore` Optimization (Mac):** Add `paper_inbox/processed` to `.stignore` on macOS if you want to keep processed PDFs archived on the Mac without syncing raw binaries back to Android.

### 3.2 Article Schema Mapping (`articles/<id>.json`)

| Field | Value / Behavior |
| --- | --- |
| **`id`** | `SHA-256("paper:" + partialPdfSha256)[:16]` (deterministic across JS and Python) |
| **`feedId`** | `"paper"` |
| **`sourceName`** | `"Research Papers"` |
| **`guid`** | `"paper:" + partialPdfSha256` |
| **`url`** | `""` (empty string; `ReaderView` hides `Open Original`) |
| **`title`** | First `#` Markdown heading from MinerU output; fallback to sanitized `originalName` |
| **`author`** | Extracted from PDF metadata (`pypdf` `reader.metadata.author`) if present; else `""` |
| **`summary`** | First `500` characters of plain text stripped from `contentHtml` |
| **`contentHtml`** | Markdown converted to HTML (`tables`, `fenced_code`) and sanitized via `nh3` |
| **`wordCount`** | Whitespace-delimited word count of plain text |
| **`publishedAt` / `fetchedAt`** | Current epoch ms (`int(time.time() * 1000)`) so papers sort to top of Inbox |
| **CRDT State Event** | Appends `{"itemId": id, "isDeleted": false, "ts": now_ms}` to `state/mac-mineru.ndjson` |

---

## 4. Mac Python Extraction Service (`~/paper-extractor/`)

### 4.1 Project Structure

```text
~/paper-extractor/
├── .venv/                   # Python 3.12 virtual environment (managed via uv)
├── config.py                # SYNC_ROOT path, tier limits, chunking thresholds
├── extractor.py             # Hashing, pypdf chunking, MinerU subprocess, HTML sanitization
├── watcher.py               # watchdog observer + single-threaded FIFO queue.Queue
├── server.py                # Optional local-only FastAPI (127.0.0.1:8765) for status/manual trigger
└── com.readingapp.mineru.plist  # macOS launchd agent definition
```

### 4.2 Environment Setup

```bash
brew install uv
mkdir -p ~/paper-extractor && cd ~/paper-extractor
uv venv .venv --python 3.12
source .venv/bin/activate
uv pip install -U "mineru>=4.0,<5" fastapi uvicorn watchdog markdown nh3 pypdf
```

### 4.3 Processing Pipeline (`extractor.py`)

1. **Atomic Stability Check:** When `watcher.py` sees a new `<partialHash>.pdf` (ignoring `.tmp` and `.syncthing.*.tmp` files), wait until file size is stable for `1.5s` and `<partialHash>.meta.json` exists.
2. **Pre-Flight Validation (`pypdf`):**
   * Verify the PDF is readable and not encrypted. If encrypted/corrupted, move to `paper_inbox/failed/` and write `<partialHash>.error.json`.
   * Read `num_pages` and optional PDF metadata (`title`, `author`).
3. **Deterministic ID Calculation:**
   * Compute `partialPdfSha256` using the exact same `64 KB head + 64 KB tail + 8-byte file size` algorithm used in `src/utils/hash.ts` (verify endianness matches TypeScript).
   * Derive `article_id = sha256(f"paper:{partial_hash}")[:16]`.
4. **Chunked Subprocess Extraction:**
   * If `num_pages <= 25`, run `mineru-kit parse <pdf> -o <tmp_md> --tier <tier>` with a `600s` timeout.
   * If `num_pages > 25`, split into `15`-page temp PDFs, run `mineru-kit parse` sequentially per chunk, and join the Markdown outputs.
5. **Markdown -> Sanitized HTML:**
   * Convert Markdown to HTML using `markdown.markdown(md_text, extensions=["tables", "fenced_code"])`.
   * Sanitize with `nh3.clean(raw_html, tags=ALLOWED_TAGS)` matching the allowlist in `src/utils/sanitize.ts`.
6. **Atomic Write & CRDT Log Append:**
   * Write `articles/<article_id>.json.tmp` and `os.replace()` to `articles/<article_id>.json`.
   * Append `{"itemId": article_id, "isDeleted": false, "ts": now_ms}\n` to `state/mac-mineru.ndjson`.
   * Move source `.pdf` and `.meta.json` into `paper_inbox/processed/`.

### 4.4 Local Status API (`server.py`, `127.0.0.1:8765`)

Optional lightweight FastAPI endpoints consumed only by the macOS Tauri app (never exposed to LAN):

* `GET /health` — returns daemon status, active job (if any), and queue depth.
* `GET /failed` — lists recent failed PDFs and error reasons from `paper_inbox/failed/`.
* `POST /retry/{partialHash}` — moves a failed PDF back into `paper_inbox/` with an upgraded tier (e.g., `flash` -> `standard`).

### 4.5 macOS `launchd` Background Agent

Install `~/Library/LaunchAgents/com.readingapp.mineru.plist` with:

* `RunAtLoad`: `true`
* `KeepAlive`: `true`
* `Nice`: `10`
* `ProcessType`: `Background`
* `EnvironmentVariables`: `SYNC_ROOT` pointing to the Syncthing root directory.

---

## 5. Reading App Integration Changes

Because extraction runs on the Mac daemon, app-side changes are minimal and cross-platform.

### 5.1 Platform Adapter (`src/platform/`)

Add `queueResearchPaper(bytes: Uint8Array, filename: string, tier: 'flash' | 'basic' | 'standard')` (or reuse `pickPdfBytes()` + `writeBinaryFile()` / `writeTextFile()`):

1. Compute `partialHash` via `src/utils/hash.ts`.
2. Write `<syncRoot>/paper_inbox/<partialHash>.pdf.tmp` and rename atomically to `<partialHash>.pdf`.
3. Write `<syncRoot>/paper_inbox/<partialHash>.meta.json` with `{ originalName: filename, tier, uploadedAt: Date.now() }`.

### 5.2 Feeds Tab UI (`src/components/FeedManager.tsx`)

Add a **"Parse Research Paper (PDF)"** card alongside *Save Article URL* and *Import PDF*:

* **Extraction Mode Selector:**
  * `Fast (Digital Papers)` -> `flash` *(default)*
  * `Standard (Math / Tables / Scans)` -> `standard`
* **Primary Button:** `Select Research Paper PDF`.
* **Feedback Banner:**
  * On Phone (Capacitor): *"Queued for Mac extraction. Once synced and processed, the paper will appear in your Inbox."*
  * On Mac (Tauri): Shows queued confirmation and, if `127.0.0.1:8765/health` is reachable, displays live extraction status.

### 5.3 Reader View (`src/components/ReaderView.tsx`)

* Hide the `Open Original` footer button when `article.url === ""`.
* *(Optional Phase 2)* Add `katex` client-side rendering so LaTeX math expressions (`$...$` / `$$...$$`) emitted by MinerU render cleanly on mobile.

---

## 6. Testing & Verification Plan

1. **Hash Parity Test:** Verify `compute_partial_sha256()` in Python produces the exact same hex digest as `src/utils/hash.ts` on identical PDF fixtures.
2. **M1 Memory & Thermal Benchmark:**
   * Test a 15-page arXiv LaTeX paper on `flash` tier (verify peak RSS < 2.5 GB and full memory release after subprocess exit).
   * Test a 40-page paper to confirm `15`-page chunking keeps peak memory flat.
   * Test a scanned two-column paper (`time-clocks.pdf`) on `standard` tier (verify peak RSS < 8 GB and clean column reading order).
3. **Syncthing End-to-End Flow:**
   * Upload a PDF from Android (Capacitor) -> verify `.tmp` rename avoids partial-file processing -> verify Mac daemon writes `articles/<id>.json` + `state/mac-mineru.ndjson` -> verify paper appears in Android Inbox under `Source -> Research Papers`.
4. **Failure Isolation:**
   * Upload an encrypted or corrupted PDF -> verify daemon moves it to `paper_inbox/failed/` with `.error.json` and continues processing subsequent queued files without crashing.

---

## 7. Implementation Checklist

* [ ] **Phase 1 — Python Environment & CLI Check:** Set up `~/paper-extractor` with `uv`, Python 3.12, and `mineru>=4.0,<5`; verify `mineru-kit parse` on a sample arXiv PDF and a scanned PDF on the M1 MacBook.
* [ ] **Phase 2 — Core Extractor & Watcher:** Implement `extractor.py` (hash parity, `pypdf` chunking, subprocess MinerU, `nh3` sanitization, atomic JSON write, `mac-mineru.ndjson` append) and `watcher.py` (single-threaded FIFO queue).
* [ ] **Phase 3 — Background Service:** Add optional `server.py` (`127.0.0.1:8765`) and install the `launchd` plist (`Nice: 10`, `ProcessType: Background`).
* [ ] **Phase 4 — Reading App Queue UI:** Add `paper_inbox/` upload action in `src/store/useRssStore.ts`, add the **Parse Research Paper (PDF)** card in `src/components/FeedManager.tsx`, and guard empty `article.url` in `src/components/ReaderView.tsx`.
* [ ] **Phase 5 — End-to-End QA:** Test phone-to-Mac-to-phone Syncthing round-trip, verify `.stignore` behavior, and benchmark peak RAM on the 16 GB M1.