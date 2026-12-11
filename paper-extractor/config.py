"""Configuration and directory layout for the Mac MinerU paper extraction service."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

TierName = Literal["flash", "basic", "standard"]

ALLOWED_TIERS: tuple[TierName, ...] = ("flash", "basic", "standard")
DEFAULT_TIER: TierName = "flash"

CHUNK_THRESHOLD_PAGES = 25
CHUNK_SIZE_PAGES = 15
MAX_PDF_BYTES = 50 * 1024 * 1024  # 50 MiB

SUBPROCESS_TIMEOUT_SECONDS = 600
STABILITY_POLL_SECONDS = 0.5
STABILITY_WAIT_SECONDS = 1.5
META_WAIT_SECONDS = 15.0

API_HOST = "127.0.0.1"
API_PORT = 8765

PAPER_FEED_ID = "paper"
PAPER_SOURCE_NAME = "Research Papers"
MINERU_STATE_LOG = "mac-mineru.ndjson"


@dataclass(frozen=True)
class Config:
    """Resolved filesystem paths and M1 memory/processing thresholds."""

    sync_root: Path
    chunk_threshold_pages: int = CHUNK_THRESHOLD_PAGES
    chunk_size_pages: int = CHUNK_SIZE_PAGES
    max_pdf_bytes: int = MAX_PDF_BYTES
    subprocess_timeout_seconds: int = SUBPROCESS_TIMEOUT_SECONDS
    stability_poll_seconds: float = STABILITY_POLL_SECONDS
    stability_wait_seconds: float = STABILITY_WAIT_SECONDS
    meta_wait_seconds: float = META_WAIT_SECONDS
    api_host: str = API_HOST
    api_port: int = API_PORT

    @classmethod
    def from_env(cls) -> "Config":
        raw_root = os.environ.get("SYNC_ROOT", "~/Sync/rss-sync")
        sync_root = Path(raw_root).expanduser().resolve()
        return cls(sync_root=sync_root)

    @property
    def paper_inbox_dir(self) -> Path:
        return self.sync_root / "paper_inbox"

    @property
    def processed_dir(self) -> Path:
        return self.paper_inbox_dir / "processed"

    @property
    def failed_dir(self) -> Path:
        return self.paper_inbox_dir / "failed"

    @property
    def articles_dir(self) -> Path:
        return self.sync_root / "articles"

    @property
    def state_dir(self) -> Path:
        return self.sync_root / "state"

    @property
    def state_log_path(self) -> Path:
        return self.state_dir / MINERU_STATE_LOG

    def ensure_directories(self) -> None:
        for directory in (
            self.paper_inbox_dir,
            self.processed_dir,
            self.failed_dir,
            self.articles_dir,
            self.state_dir,
        ):
            directory.mkdir(parents=True, exist_ok=True)
