# Mac-Only MinerU Paper Extractor (`paper-extractor`)

Background Python 3.12 daemon powered by **MinerU 4.x** (`mineru>=4.0,<5`) for Personal RSS Reader.
Watches `<SYNC_ROOT>/paper_inbox/` for queued research paper PDFs, processes them **one at a time** (`concurrency = 1`) in isolated `mineru-kit parse` subprocesses, chunks PDFs > 25 pages into 15-page segments, sanitizes Markdown -> HTML via `nh3`, writes `<SYNC_ROOT>/articles/<id>.json`, and appends a CRDT state event to `<SYNC_ROOT>/state/mac-mineru.ndjson`.

## Setup on macOS

```bash
cd paper-extractor
./install.sh
```

Or manually:

```bash
brew install uv
mkdir -p ~/paper-extractor && cd ~/paper-extractor
uv venv .venv --python 3.12
source .venv/bin/activate
uv pip install -U "mineru>=4.0,<5" fastapi uvicorn watchdog markdown nh3 pypdf
```

## Endpoints (`127.0.0.1:8765`)

- `GET /health` — daemon status, active job, queue depth, processed/failed counts.
- `GET /failed` — recent failed PDFs and `.error.json` details from `paper_inbox/failed/`.
- `POST /retry/{partialHash}` — moves a failed PDF back into `paper_inbox/` (auto-upgrading tier `flash` -> `basic` -> `standard`, or accepting `{"tier": "standard"}`).
