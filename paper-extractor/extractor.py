"""PDF validation, deterministic hashing, MinerU subprocess parsing, and atomic article output."""

from __future__ import annotations

import fcntl
import hashlib
import json
import logging
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
import time
from collections import deque
from dataclasses import dataclass
from datetime import datetime, timezone
from html.parser import HTMLParser
from pathlib import Path
from typing import Any

import markdown
import nh3
from pypdf import PdfReader, PdfWriter

from config import (
    ALLOWED_TIERS,
    DEFAULT_TIER,
    PAPER_FEED_ID,
    PAPER_SOURCE_NAME,
    Config,
    TierName,
)

logger = logging.getLogger(__name__)

PARTIAL_SHA256_CHUNK_SIZE = 65_536

# Semantic HTML allowlist aligned with src/utils/sanitize.ts (DOMPurify HTML profile minus active/form tags)
ALLOWED_HTML_TAGS: set[str] = {
    "a",
    "abbr",
    "b",
    "blockquote",
    "br",
    "caption",
    "code",
    "dd",
    "del",
    "details",
    "div",
    "dl",
    "dt",
    "em",
    "figcaption",
    "figure",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "hr",
    "i",
    "img",
    "ins",
    "kbd",
    "li",
    "mark",
    "ol",
    "p",
    "pre",
    "q",
    "s",
    "samp",
    "small",
    "span",
    "strong",
    "sub",
    "summary",
    "sup",
    "table",
    "tbody",
    "td",
    "tfoot",
    "th",
    "thead",
    "tr",
    "u",
    "ul",
    "var",
}

ALLOWED_HTML_ATTRIBUTES: dict[str, set[str]] = {
    "a": {"href", "title", "target"},
    "img": {"src", "alt", "title", "width", "height", "loading", "referrerpolicy"},
    "code": {"class"},
    "pre": {"class"},
    "th": {"colspan", "rowspan", "align"},
    "td": {"colspan", "rowspan", "align"},
    "ol": {"start", "type"},
    "li": {"value"},
}

SAFE_URL_SCHEMES: set[str] = {"http", "https", "mailto"}

_H1_HEADING_RE = re.compile(r"^\s*#\s+(.+?)\s*#*\s*$")
_WHITESPACE_RE = re.compile(r"\s+")


class PdfExtractionError(Exception):
    """Structured error raised when a queued PDF cannot be validated or extracted."""

    def __init__(self, reason: str, message: str) -> None:
        super().__init__(message)
        self.reason = reason
        self.message = message


@dataclass(frozen=True)
class PdfMetadata:
    num_pages: int
    title: str
    author: str
    file_size: int


@dataclass(frozen=True)
class ProcessedPaperResult:
    article: dict[str, Any]
    partial_hash: str
    tier: TierName
    article_path: Path
    processed_pdf_path: Path
    log_path: Path | None = None


class _JobLogWriter:
    """Thread-safe per-PDF log writer streaming to `<stem>.log.tmp` and finalizing to processed/ or failed/."""

    def __init__(self, tmp_log_path: Path) -> None:
        self.tmp_log_path = tmp_log_path
        self.tmp_log_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._handle = self.tmp_log_path.open("a", encoding="utf-8")

    def log(self, message: str) -> None:
        ts = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
        self.write_raw(f"[{ts}] {message}\n")

    def write_raw(self, text: str) -> None:
        if not text:
            return
        with self._lock:
            if self._handle.closed:
                return
            self._handle.write(text)
            self._handle.flush()

    def finalize(self, dest_dir: Path, stem: str) -> Path:
        with self._lock:
            if not self._handle.closed:
                self._handle.flush()
                self._handle.close()
        dest_dir.mkdir(parents=True, exist_ok=True)
        dest_path = dest_dir / f"{stem}.log"
        if self.tmp_log_path.exists():
            os.replace(self.tmp_log_path, dest_path)
        return dest_path


class _HtmlTextStripper(HTMLParser):
    """Extract clean plain text from HTML without regex tag stripping."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self._parts: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag in {
            "p",
            "br",
            "div",
            "li",
            "tr",
            "h1",
            "h2",
            "h3",
            "h4",
            "h5",
            "h6",
            "blockquote",
            "pre",
        }:
            self._parts.append(" ")

    def handle_endtag(self, tag: str) -> None:
        if tag in {"p", "div", "li", "tr", "td", "th", "h1", "h2", "h3", "h4", "h5", "h6"}:
            self._parts.append(" ")

    def handle_data(self, data: str) -> None:
        self._parts.append(data)

    def get_text(self) -> str:
        return _WHITESPACE_RE.sub(" ", "".join(self._parts)).strip()


def compute_partial_sha256(file_path: Path) -> str:
    """Compute partial SHA-256 matching src/utils/hash.ts and src-tauri/src/lib.rs.

    Digest = SHA-256(first min(64KB, size) || (if size > 64KB: last 64KB) || u64_le(size))[:16]
    """
    file_size = file_path.stat().st_size
    hasher = hashlib.sha256()
    chunk = min(PARTIAL_SHA256_CHUNK_SIZE, file_size)

    if chunk > 0:
        with file_path.open("rb") as handle:
            head = handle.read(chunk)
            hasher.update(head)
            if file_size > PARTIAL_SHA256_CHUNK_SIZE:
                handle.seek(-chunk, os.SEEK_END)
                tail = handle.read(chunk)
                hasher.update(tail)

    hasher.update(struct.pack("<Q", file_size))
    return hasher.hexdigest()[:16]


def compute_paper_article_id(partial_hash: str) -> str:
    """Compute deterministic article ID: SHA-256('paper:' + partial_hash)[:16]."""
    return hashlib.sha256(f"paper:{partial_hash}".encode("utf-8")).hexdigest()[:16]


def validate_tier(raw_tier: Any) -> TierName:
    """Validate extraction tier against M1-safe tiers (disallowing 'advanced')."""
    if raw_tier is None or raw_tier == "":
        return DEFAULT_TIER
    if not isinstance(raw_tier, str):
        raise PdfExtractionError("INVALID_TIER", f"Invalid extraction tier: {raw_tier!r}")
    normalized = raw_tier.strip().lower()
    if normalized == "advanced":
        raise PdfExtractionError(
            "TIER_DISABLED",
            "The 'advanced' MinerU tier is disabled on 16 GB M1 Macs to prevent memory exhaustion.",
        )
    if normalized not in ALLOWED_TIERS:
        raise PdfExtractionError(
            "INVALID_TIER",
            f"Unsupported extraction tier '{raw_tier}'. Allowed: {', '.join(ALLOWED_TIERS)}.",
        )
    return normalized  # type: ignore[return-value]


def _clean_metadata_text(value: Any) -> str:
    if not isinstance(value, str):
        return ""
    cleaned = _WHITESPACE_RE.sub(" ", value).strip()
    return cleaned


def validate_pdf(pdf_path: Path, max_pdf_bytes: int) -> PdfMetadata:
    """Verify PDF size, readability, encryption state, page count, and metadata via pypdf."""
    if not pdf_path.is_file():
        raise PdfExtractionError("MISSING_FILE", f"PDF file not found: {pdf_path.name}")

    file_size = pdf_path.stat().st_size
    if file_size <= 0:
        raise PdfExtractionError("EMPTY_FILE", f"PDF file '{pdf_path.name}' is empty.")
    if file_size > max_pdf_bytes:
        limit_mib = max_pdf_bytes // (1024 * 1024)
        raise PdfExtractionError(
            "FILE_TOO_LARGE",
            f"PDF '{pdf_path.name}' ({file_size} bytes) exceeds the {limit_mib} MiB limit.",
        )

    try:
        reader = PdfReader(str(pdf_path))
    except Exception as exc:
        raise PdfExtractionError("CORRUPTED_PDF", f"Failed to read PDF '{pdf_path.name}': {exc}") from exc

    if reader.is_encrypted:
        raise PdfExtractionError(
            "ENCRYPTED_PDF",
            f"PDF '{pdf_path.name}' is encrypted or password-protected.",
        )

    try:
        num_pages = len(reader.pages)
    except Exception as exc:
        raise PdfExtractionError(
            "CORRUPTED_PDF",
            f"Unable to read pages from PDF '{pdf_path.name}': {exc}",
        ) from exc

    if num_pages <= 0:
        raise PdfExtractionError("EMPTY_PDF", f"PDF '{pdf_path.name}' has no pages.")

    meta = reader.metadata
    title = _clean_metadata_text(getattr(meta, "title", None) if meta else None)
    author = _clean_metadata_text(getattr(meta, "author", None) if meta else None)
    return PdfMetadata(num_pages=num_pages, title=title, author=author, file_size=file_size)


def resolve_mineru_executable() -> str:
    """Find mineru-kit inside the active Python environment or PATH."""
    candidates = [
        Path(sys.executable).parent / "mineru-kit",
        Path(sys.prefix) / "bin" / "mineru-kit",
    ]
    for candidate in candidates:
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return str(candidate)
    found = shutil.which("mineru-kit")
    if found:
        return found
    raise PdfExtractionError(
        "MINERU_NOT_FOUND",
        "mineru-kit executable not found in the active Python environment or PATH.",
    )


def _read_mineru_output(output_target: Path) -> str:
    if output_target.is_file():
        return output_target.read_text(encoding="utf-8")
    if output_target.is_dir():
        md_files = sorted(output_target.rglob("*.md"))
        if md_files:
            return "\n\n".join(p.read_text(encoding="utf-8") for p in md_files)
    raise PdfExtractionError(
        "MINERU_NO_OUTPUT",
        f"MinerU exited without producing Markdown output at {output_target}.",
    )


def run_mineru_subprocess(
    pdf_path: Path,
    output_md_path: Path,
    tier: TierName,
    timeout_seconds: int,
    mineru_bin: str | None = None,
    job_log: _JobLogWriter | None = None,
) -> str:
    """Invoke `mineru-kit parse` in an isolated subprocess so Metal/MLX memory is fully reclaimed."""
    executable = mineru_bin or resolve_mineru_executable()
    cmd = [executable, "parse", str(pdf_path), "-o", str(output_md_path), "--tier", tier]
    cmd_line = " ".join(cmd)
    logger.info("Running MinerU subprocess: %s", cmd_line)
    if job_log:
        job_log.log(f"Running MinerU subprocess: {cmd_line}")

    try:
        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            bufsize=1,
        )
    except OSError as exc:
        if job_log:
            job_log.log(f"Failed to launch MinerU subprocess: {exc}")
        raise PdfExtractionError(
            "MINERU_EXEC_ERROR",
            f"Failed to launch MinerU subprocess: {exc}",
        ) from exc

    tail_lines: deque[str] = deque(maxlen=40)

    def _drain_output() -> None:
        if proc.stdout is None:
            return
        for line in proc.stdout:
            if job_log:
                job_log.write_raw(line)
            tail_lines.append(line.rstrip("\r\n"))

    reader_thread = threading.Thread(target=_drain_output, daemon=True)
    reader_thread.start()

    try:
        returncode = proc.wait(timeout=timeout_seconds)
    except subprocess.TimeoutExpired as exc:
        proc.kill()
        proc.wait()
        reader_thread.join(timeout=2.0)
        if job_log:
            job_log.log(f"ERROR: MinerU timed out after {timeout_seconds}s")
        raise PdfExtractionError(
            "EXTRACTION_TIMEOUT",
            f"MinerU timed out after {timeout_seconds}s while parsing '{pdf_path.name}'.",
        ) from exc

    reader_thread.join(timeout=2.0)

    if returncode != 0:
        snippet = "\n".join(tail_lines).strip()[-600:]
        if job_log:
            job_log.log(f"ERROR: MinerU exited with code {returncode}")
        raise PdfExtractionError(
            "MINERU_FAILED",
            f"MinerU exited with code {returncode}: {snippet or 'unknown error'}",
        )

    if job_log:
        job_log.log("MinerU subprocess exited with code 0")
    return _read_mineru_output(output_md_path)


def extract_markdown_with_chunking(
    pdf_path: Path,
    tier: TierName,
    num_pages: int,
    config: Config,
    mineru_bin: str | None = None,
    job_log: _JobLogWriter | None = None,
) -> str:
    """Parse PDF via MinerU, splitting PDFs > chunk_threshold_pages into chunk_size_pages chunks."""
    executable = mineru_bin or resolve_mineru_executable()
    with tempfile.TemporaryDirectory(prefix="mineru_job_") as tmp_dir_str:
        tmp_dir = Path(tmp_dir_str)
        if num_pages <= config.chunk_threshold_pages:
            out_md = tmp_dir / "output.md"
            return run_mineru_subprocess(
                pdf_path=pdf_path,
                output_md_path=out_md,
                tier=tier,
                timeout_seconds=config.subprocess_timeout_seconds,
                mineru_bin=executable,
                job_log=job_log,
            )

        reader = PdfReader(str(pdf_path))
        chunk_markdowns: list[str] = []
        chunk_index = 0
        for start in range(0, num_pages, config.chunk_size_pages):
            end = min(start + config.chunk_size_pages, num_pages)
            writer = PdfWriter()
            for page_idx in range(start, end):
                writer.add_page(reader.pages[page_idx])

            chunk_pdf = tmp_dir / f"chunk_{chunk_index:03d}.pdf"
            with chunk_pdf.open("wb") as handle:
                writer.write(handle)

            chunk_md_path = tmp_dir / f"chunk_{chunk_index:03d}.md"
            msg = f"Parsing PDF chunk {chunk_index + 1} (pages {start + 1}-{end} of {num_pages}) for '{pdf_path.name}'"
            logger.info(msg)
            if job_log:
                job_log.log(msg)
            chunk_md = run_mineru_subprocess(
                pdf_path=chunk_pdf,
                output_md_path=chunk_md_path,
                tier=tier,
                timeout_seconds=config.subprocess_timeout_seconds,
                mineru_bin=executable,
                job_log=job_log,
            )
            if chunk_md.strip():
                chunk_markdowns.append(chunk_md.strip())
            chunk_index += 1

        return "\n\n".join(chunk_markdowns)


def markdown_to_sanitized_html(md_text: str) -> str:
    """Convert MinerU Markdown to sanitized semantic HTML via markdown + nh3."""
    raw_html = markdown.markdown(md_text or "", extensions=["tables", "fenced_code"])
    return nh3.clean(
        raw_html,
        tags=ALLOWED_HTML_TAGS,
        attributes=ALLOWED_HTML_ATTRIBUTES,
        url_schemes=SAFE_URL_SCHEMES,
        link_rel="noopener noreferrer",
        strip_comments=True,
    )


def strip_html_to_text(html_text: str) -> str:
    """Strip HTML tags into normalized plain text."""
    if not html_text:
        return ""
    stripper = _HtmlTextStripper()
    stripper.feed(html_text)
    stripper.close()
    return stripper.get_text()


def extract_title_from_markdown(md_text: str) -> str:
    """Return the first `#` Markdown heading if present."""
    for line in (md_text or "").splitlines():
        match = _H1_HEADING_RE.match(line)
        if match:
            candidate = _WHITESPACE_RE.sub(" ", match.group(1)).strip()
            if candidate:
                return candidate
    return ""


def sanitize_filename_title(original_name: str) -> str:
    """Derive a readable fallback title from an uploaded PDF filename."""
    base = Path(original_name or "research-paper.pdf").name
    if base.lower().endswith(".pdf"):
        base = base[:-4]
    cleaned = _WHITESPACE_RE.sub(" ", base.replace("_", " ")).strip(" .-")
    return cleaned or "Untitled Research Paper"


def load_sidecar_metadata(pdf_path: Path) -> dict[str, Any]:
    """Load sibling <stem>.meta.json sidecar if present."""
    meta_path = pdf_path.with_suffix(".meta.json")
    if not meta_path.is_file():
        return {}
    try:
        raw = json.loads(meta_path.read_text(encoding="utf-8"))
        return raw if isinstance(raw, dict) else {}
    except Exception as exc:
        raise PdfExtractionError("INVALID_META", f"Invalid sidecar metadata '{meta_path.name}': {exc}") from exc


def atomic_write_json(target_path: Path, payload: Any) -> None:
    """Write JSON to a .tmp file and atomically replace target_path."""
    target_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = target_path.with_name(f"{target_path.name}.tmp")
    serialized = json.dumps(payload, ensure_ascii=False)
    with tmp_path.open("w", encoding="utf-8") as handle:
        handle.write(serialized)
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(tmp_path, target_path)


def append_mineru_state_event(state_log_path: Path, article_id: str, ts_ms: int) -> None:
    """Append a CRDT state event to state/mac-mineru.ndjson under an exclusive file lock."""
    state_log_path.parent.mkdir(parents=True, exist_ok=True)
    event = {
        "itemId": article_id,
        "articleId": article_id,
        "itemType": "article",
        "feedId": PAPER_FEED_ID,
        "isDeleted": False,
        "ts": ts_ms,
    }
    line = json.dumps(event, separators=(",", ":")) + "\n"
    with state_log_path.open("a", encoding="utf-8") as handle:
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
        try:
            handle.write(line)
            handle.flush()
            os.fsync(handle.fileno())
        finally:
            fcntl.flock(handle.fileno(), fcntl.LOCK_UN)


def _archive_file(src: Path, dest_dir: Path) -> Path:
    dest_dir.mkdir(parents=True, exist_ok=True)
    dest = dest_dir / src.name
    shutil.move(str(src), str(dest))
    return dest


def move_to_failed(
    pdf_path: Path,
    config: Config,
    reason: str,
    message: str,
    tier: str = DEFAULT_TIER,
    meta: dict[str, Any] | None = None,
    log_path: Path | None = None,
) -> Path:
    """Move a rejected/corrupted PDF and sidecar to paper_inbox/failed/ with an error JSON."""
    config.failed_dir.mkdir(parents=True, exist_ok=True)
    meta_path = pdf_path.with_suffix(".meta.json")

    if pdf_path.exists():
        _archive_file(pdf_path, config.failed_dir)
    if meta_path.exists():
        _archive_file(meta_path, config.failed_dir)

    error_payload: dict[str, Any] = {
        "partialHash": pdf_path.stem,
        "fileName": pdf_path.name,
        "originalName": (meta or {}).get("originalName") or pdf_path.name,
        "tier": tier,
        "reason": reason,
        "error": message,
        "failedAt": int(time.time() * 1000),
    }
    if log_path is not None:
        error_payload["logFile"] = str(log_path)
    error_path = config.failed_dir / f"{pdf_path.stem}.error.json"
    atomic_write_json(error_path, error_payload)
    return error_path


def process_queued_pdf(
    pdf_path: Path,
    config: Config,
    mineru_bin: str | None = None,
) -> ProcessedPaperResult:
    """Process a single queued PDF from paper_inbox/ into articles/<id>.json + mac-mineru.ndjson."""
    config.ensure_directories()
    meta: dict[str, Any] = {}
    tier: TierName = DEFAULT_TIER
    meta_path = pdf_path.with_suffix(".meta.json")
    job_log = _JobLogWriter(config.paper_inbox_dir / f"{pdf_path.stem}.log.tmp")
    job_log.log(f"=== Starting extraction for {pdf_path.name} ===")

    try:
        meta = load_sidecar_metadata(pdf_path)
        tier = validate_tier(meta.get("tier"))
        original_name = str(meta.get("originalName") or pdf_path.name)
        job_log.log(f"Metadata: originalName={original_name!r}, tier={tier}, sourceDevice={meta.get('sourceDevice', 'unknown')}")

        pdf_meta = validate_pdf(pdf_path, max_pdf_bytes=config.max_pdf_bytes)
        job_log.log(f"Validated PDF: {pdf_meta.num_pages} page(s), {pdf_meta.file_size} bytes")
        partial_hash = compute_partial_sha256(pdf_path)
        article_id = compute_paper_article_id(partial_hash)

        md_text = extract_markdown_with_chunking(
            pdf_path=pdf_path,
            tier=tier,
            num_pages=pdf_meta.num_pages,
            config=config,
            mineru_bin=mineru_bin,
            job_log=job_log,
        )
        content_html = markdown_to_sanitized_html(md_text)
        plain_text = strip_html_to_text(content_html)
        if not plain_text:
            raise PdfExtractionError(
                "EMPTY_EXTRACTION",
                f"MinerU produced empty text for '{original_name}'.",
            )

        title = (
            extract_title_from_markdown(md_text)
            or pdf_meta.title
            or sanitize_filename_title(original_name)
        )
        now_ms = int(time.time() * 1000)
        word_count = len(plain_text.split())
        summary = plain_text[:500]

        article = {
            "id": article_id,
            "feedId": PAPER_FEED_ID,
            "sourceName": PAPER_SOURCE_NAME,
            "guid": f"paper:{partial_hash}",
            "url": "",
            "title": title,
            "author": pdf_meta.author,
            "summary": summary,
            "contentHtml": content_html,
            "wordCount": word_count,
            "publishedAt": now_ms,
            "fetchedAt": now_ms,
        }

        article_path = config.articles_dir / f"{article_id}.json"
        atomic_write_json(article_path, article)
        append_mineru_state_event(config.state_log_path, article_id=article_id, ts_ms=now_ms)

        processed_pdf = _archive_file(pdf_path, config.processed_dir)
        if meta_path.exists():
            _archive_file(meta_path, config.processed_dir)

        job_log.log(f"SUCCEEDED: title={title!r}, words={word_count}, articleId={article_id}")
        final_log_path = job_log.finalize(config.processed_dir, pdf_path.stem)

        logger.info(
            "Extracted '%s' (%d pages, %d words, tier=%s) -> %s",
            title,
            pdf_meta.num_pages,
            word_count,
            tier,
            article_path.name,
        )
        return ProcessedPaperResult(
            article=article,
            partial_hash=partial_hash,
            tier=tier,
            article_path=article_path,
            processed_pdf_path=processed_pdf,
            log_path=final_log_path,
        )
    except PdfExtractionError as exc:
        logger.warning("Extraction failed for '%s' (%s): %s", pdf_path.name, exc.reason, exc.message)
        job_log.log(f"FAILED ({exc.reason}): {exc.message}")
        final_log_path = job_log.finalize(config.failed_dir, pdf_path.stem)
        move_to_failed(
            pdf_path=pdf_path,
            config=config,
            reason=exc.reason,
            message=exc.message,
            tier=str(meta.get("tier") or tier),
            meta=meta,
            log_path=final_log_path,
        )
        raise
    except Exception as exc:
        logger.exception("Unexpected error processing '%s'", pdf_path.name)
        job_log.log(f"FAILED (UNEXPECTED_ERROR): {exc}")
        final_log_path = job_log.finalize(config.failed_dir, pdf_path.stem)
        move_to_failed(
            pdf_path=pdf_path,
            config=config,
            reason="UNEXPECTED_ERROR",
            message=str(exc),
            tier=str(meta.get("tier") or tier),
            meta=meta,
            log_path=final_log_path,
        )
        raise PdfExtractionError("UNEXPECTED_ERROR", str(exc)) from exc
