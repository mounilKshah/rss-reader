"""Local-only FastAPI status & retry server (127.0.0.1:8765) + watcher entrypoint."""

from __future__ import annotations

import json
import logging
import re
import shutil
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import uvicorn
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import PlainTextResponse
from pydantic import BaseModel

from config import ALLOWED_TIERS, Config, TierName
from extractor import atomic_write_json, validate_tier
from watcher import PaperInboxWatcher

logger = logging.getLogger(__name__)

_SAFE_HASH_RE = re.compile(r"^[a-zA-Z0-9_-]{8,64}$")


class RetryRequest(BaseModel):
    tier: str | None = None


def _next_retry_tier(current_tier: str | None) -> TierName:
    if current_tier == "flash":
        return "basic"
    if current_tier == "basic":
        return "standard"
    return "standard"


def create_app(
    config: Config | None = None,
    watcher: PaperInboxWatcher | None = None,
    manage_watcher_lifecycle: bool = True,
) -> FastAPI:
    resolved_config = config or Config.from_env()
    resolved_watcher = watcher or PaperInboxWatcher(resolved_config)

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        if manage_watcher_lifecycle:
            resolved_watcher.start()
        try:
            yield
        finally:
            if manage_watcher_lifecycle:
                resolved_watcher.stop()

    app = FastAPI(
        title="Personal RSS Reader - MinerU Paper Extractor",
        version="0.1.0",
        lifespan=lifespan,
    )

    app.add_middleware(
        CORSMiddleware,
        allow_origin_regex=r"^(https?://(localhost|127\.0\.0\.1)(:\d+)?|tauri://localhost|https://tauri\.localhost)$",
        allow_methods=["GET", "POST"],
        allow_headers=["*"],
    )

    @app.get("/health")
    def get_health() -> dict[str, Any]:
        return resolved_watcher.status.snapshot(
            queue_depth=resolved_watcher.queue_depth,
            sync_root=resolved_config.sync_root,
        )

    @app.get("/failed")
    def get_failed() -> dict[str, Any]:
        resolved_config.ensure_directories()
        items: list[dict[str, Any]] = []
        for error_file in sorted(
            resolved_config.failed_dir.glob("*.error.json"),
            key=lambda p: p.stat().st_mtime,
            reverse=True,
        ):
            try:
                parsed = json.loads(error_file.read_text(encoding="utf-8"))
                if isinstance(parsed, dict):
                    items.append(parsed)
            except Exception:
                continue
        return {"failed": items}

    @app.post("/retry/{partial_hash}")
    def post_retry(partial_hash: str, body: RetryRequest | None = None) -> dict[str, Any]:
        if not _SAFE_HASH_RE.match(partial_hash):
            raise HTTPException(status_code=400, detail="Invalid partialHash format.")

        resolved_config.ensure_directories()
        failed_pdf = resolved_config.failed_dir / f"{partial_hash}.pdf"
        if not failed_pdf.is_file():
            raise HTTPException(status_code=404, detail=f"Failed PDF not found for {partial_hash}.")

        failed_meta = resolved_config.failed_dir / f"{partial_hash}.meta.json"
        failed_err = resolved_config.failed_dir / f"{partial_hash}.error.json"
        failed_log = resolved_config.failed_dir / f"{partial_hash}.log"

        meta: dict[str, Any] = {}
        if failed_meta.is_file():
            try:
                loaded = json.loads(failed_meta.read_text(encoding="utf-8"))
                if isinstance(loaded, dict):
                    meta = loaded
            except Exception:
                meta = {}

        if body and body.tier:
            try:
                target_tier = validate_tier(body.tier)
            except Exception as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from exc
        else:
            current = str(meta.get("tier") or "")
            target_tier = _next_retry_tier(current if current in ALLOWED_TIERS else None)

        meta["tier"] = target_tier
        meta.setdefault("originalName", failed_pdf.name)

        inbox_meta = resolved_config.paper_inbox_dir / f"{partial_hash}.meta.json"
        inbox_pdf = resolved_config.paper_inbox_dir / f"{partial_hash}.pdf"
        inbox_log_tmp = resolved_config.paper_inbox_dir / f"{partial_hash}.log.tmp"

        atomic_write_json(inbox_meta, meta)
        if failed_log.is_file():
            shutil.move(str(failed_log), str(inbox_log_tmp))
        shutil.move(str(failed_pdf), str(inbox_pdf))
        if failed_meta.is_file():
            failed_meta.unlink(missing_ok=True)
        if failed_err.is_file():
            failed_err.unlink(missing_ok=True)

        resolved_watcher.enqueue(inbox_pdf)
        return {
            "status": "requeued",
            "partialHash": partial_hash,
            "tier": target_tier,
        }

    @app.get("/logs/{partial_hash}", response_class=PlainTextResponse)
    def get_job_log(partial_hash: str) -> str:
        if not _SAFE_HASH_RE.match(partial_hash):
            raise HTTPException(status_code=400, detail="Invalid partialHash format.")

        resolved_config.ensure_directories()
        for candidate in (
            resolved_config.paper_inbox_dir / f"{partial_hash}.log.tmp",
            resolved_config.processed_dir / f"{partial_hash}.log",
            resolved_config.failed_dir / f"{partial_hash}.log",
        ):
            if candidate.is_file():
                return candidate.read_text(encoding="utf-8", errors="replace")

        raise HTTPException(status_code=404, detail=f"No log found for {partial_hash}.")

    return app


app = create_app()


def main() -> None:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
    )
    config = Config.from_env()
    uvicorn.run(
        app,
        host=config.api_host,
        port=config.api_port,
        log_level="info",
    )


if __name__ == "__main__":
    main()
