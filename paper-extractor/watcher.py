"""Watchdog observer and strict single-threaded FIFO worker for paper_inbox/."""

from __future__ import annotations

import logging
import queue
import re
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from watchdog.events import FileSystemEvent, FileSystemEventHandler
from watchdog.observers import Observer

from config import Config
from extractor import PdfExtractionError, process_queued_pdf

logger = logging.getLogger(__name__)

_SYNCTHING_TMP_RE = re.compile(r"^\.syncthing\..*\.tmp$", re.IGNORECASE)
_SYNC_CONFLICT_RE = re.compile(r"\.sync-conflict-", re.IGNORECASE)


def is_ignored_inbox_file(path: Path) -> bool:
    """Return True for temp, hidden, Syncthing partial, or non-PDF files."""
    name = path.name
    if not name or name.startswith("."):
        return True
    if name.endswith(".tmp") or _SYNCTHING_TMP_RE.match(name) or _SYNC_CONFLICT_RE.search(name):
        return True
    if not name.lower().endswith(".pdf"):
        return True
    return False


@dataclass
class ExtractorStatus:
    """Thread-safe live status exposed by server.py."""

    started_at: int = field(default_factory=lambda: int(time.time() * 1000))
    active_job: dict[str, Any] | None = None
    processed_count: int = 0
    failed_count: int = 0
    last_completed: dict[str, Any] | None = None
    last_error: dict[str, Any] | None = None
    _lock: threading.Lock = field(default_factory=threading.Lock, repr=False)

    def set_active(self, pdf_path: Path) -> None:
        with self._lock:
            self.active_job = {
                "fileName": pdf_path.name,
                "partialHash": pdf_path.stem,
                "startedAt": int(time.time() * 1000),
            }

    def mark_succeeded(self, article: dict[str, Any], tier: str) -> None:
        with self._lock:
            self.active_job = None
            self.processed_count += 1
            self.last_completed = {
                "articleId": article["id"],
                "title": article["title"],
                "tier": tier,
                "completedAt": int(time.time() * 1000),
            }

    def mark_failed(self, pdf_path: Path, reason: str, message: str) -> None:
        with self._lock:
            self.active_job = None
            self.failed_count += 1
            self.last_error = {
                "fileName": pdf_path.name,
                "partialHash": pdf_path.stem,
                "reason": reason,
                "error": message,
                "failedAt": int(time.time() * 1000),
            }

    def snapshot(self, queue_depth: int, sync_root: Path) -> dict[str, Any]:
        with self._lock:
            return {
                "status": "ok",
                "concurrency": 1,
                "syncRoot": str(sync_root),
                "startedAt": self.started_at,
                "queueDepth": queue_depth,
                "activeJob": dict(self.active_job) if self.active_job else None,
                "processedCount": self.processed_count,
                "failedCount": self.failed_count,
                "lastCompleted": dict(self.last_completed) if self.last_completed else None,
                "lastError": dict(self.last_error) if self.last_error else None,
            }


def wait_for_stable_pdf_and_meta(
    pdf_path: Path,
    config: Config,
    stop_event: threading.Event | None = None,
) -> bool:
    """Wait until PDF size is stable for stability_wait_seconds and sibling .meta.json exists."""
    if not pdf_path.is_file():
        return False

    poll = max(0.05, config.stability_poll_seconds)
    stable_required = max(0.0, config.stability_wait_seconds)
    meta_deadline = time.monotonic() + max(0.5, config.meta_wait_seconds)
    meta_path = pdf_path.with_suffix(".meta.json")

    last_size: int | None = None
    stable_since: float | None = None

    while True:
        if stop_event and stop_event.is_set():
            return False
        if not pdf_path.is_file():
            return False

        current_size = pdf_path.stat().st_size
        now = time.monotonic()
        if last_size is None or current_size != last_size:
            last_size = current_size
            stable_since = now
        else:
            size_stable = stable_since is not None and (now - stable_since) >= stable_required
            if size_stable and (meta_path.is_file() or now >= meta_deadline):
                return True

        time.sleep(poll)


class _InboxEventHandler(FileSystemEventHandler):
    """Watchdog handler forwarding new top-level paper_inbox/*.pdf files to the FIFO queue."""

    def __init__(self, watcher: "PaperInboxWatcher") -> None:
        self._watcher = watcher

    def _maybe_enqueue(self, raw_path: str | bytes) -> None:
        path_str = raw_path.decode("utf-8", errors="ignore") if isinstance(raw_path, bytes) else raw_path
        path = Path(path_str)
        if path.parent.resolve() != self._watcher.config.paper_inbox_dir.resolve():
            return
        if not is_ignored_inbox_file(path):
            self._watcher.enqueue(path)

    def on_created(self, event: FileSystemEvent) -> None:
        if not event.is_directory:
            self._maybe_enqueue(event.src_path)

    def on_moved(self, event: FileSystemEvent) -> None:
        if not event.is_directory and getattr(event, "dest_path", None):
            self._maybe_enqueue(event.dest_path)


class PaperInboxWatcher:
    """Watches paper_inbox/ and drains jobs sequentially (concurrency = 1)."""

    def __init__(self, config: Config, mineru_bin: str | None = None) -> None:
        self.config = config
        self.mineru_bin = mineru_bin
        self.status = ExtractorStatus()
        self._queue: queue.Queue[Path | None] = queue.Queue()
        self._queued_paths: set[Path] = set()
        self._queue_lock = threading.Lock()
        self._stop_event = threading.Event()
        self._worker_thread: threading.Thread | None = None
        self._observer: Observer | None = None

    def enqueue(self, pdf_path: Path) -> bool:
        resolved = pdf_path.resolve()
        if is_ignored_inbox_file(resolved):
            return False
        if resolved.parent != self.config.paper_inbox_dir.resolve():
            return False
        with self._queue_lock:
            if resolved in self._queued_paths:
                return False
            self._queued_paths.add(resolved)
            self._queue.put(resolved)
            logger.info("Queued PDF for extraction: %s", resolved.name)
            return True

    def scan_existing(self) -> int:
        self.config.ensure_directories()
        count = 0
        for entry in sorted(self.config.paper_inbox_dir.iterdir()):
            if entry.is_file() and not is_ignored_inbox_file(entry):
                if self.enqueue(entry):
                    count += 1
        return count

    @property
    def queue_depth(self) -> int:
        return self._queue.qsize()

    def _run_worker(self) -> None:
        while not self._stop_event.is_set():
            try:
                item = self._queue.get(timeout=0.5)
            except queue.Empty:
                continue

            if item is None:
                self._queue.task_done()
                break

            try:
                if not item.is_file():
                    continue
                if not wait_for_stable_pdf_and_meta(item, self.config, self._stop_event):
                    continue
                self.status.set_active(item)
                result = process_queued_pdf(item, self.config, mineru_bin=self.mineru_bin)
                self.status.mark_succeeded(result.article, result.tier)
            except PdfExtractionError as exc:
                self.status.mark_failed(item, exc.reason, exc.message)
            except Exception as exc:
                self.status.mark_failed(item, "UNEXPECTED_ERROR", str(exc))
            finally:
                with self._queue_lock:
                    self._queued_paths.discard(item)
                self._queue.task_done()

    def start(self) -> None:
        self.config.ensure_directories()
        self._stop_event.clear()

        self._worker_thread = threading.Thread(
            target=self._run_worker,
            name="mineru-paper-worker",
            daemon=True,
        )
        self._worker_thread.start()

        self.scan_existing()

        handler = _InboxEventHandler(self)
        self._observer = Observer()
        self._observer.schedule(handler, str(self.config.paper_inbox_dir), recursive=False)
        self._observer.start()
        logger.info("Watching %s (concurrency=1)", self.config.paper_inbox_dir)

    def stop(self, timeout: float = 5.0) -> None:
        self._stop_event.set()
        if self._observer is not None:
            self._observer.stop()
            self._observer.join(timeout=timeout)
            self._observer = None
        self._queue.put(None)
        if self._worker_thread is not None:
            self._worker_thread.join(timeout=timeout)
            self._worker_thread = None


def main() -> None:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
    )
    config = Config.from_env()
    watcher = PaperInboxWatcher(config)
    watcher.start()
    try:
        while True:
            time.sleep(1.0)
    except KeyboardInterrupt:
        logger.info("Shutting down paper watcher...")
    finally:
        watcher.stop()


if __name__ == "__main__":
    main()
