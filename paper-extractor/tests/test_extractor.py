"""Tests for the Mac-only MinerU paper extraction service."""

from __future__ import annotations

import hashlib
import io
import json
import struct
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

# Ensure paper-extractor/ is importable when running unittest or pytest
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from pypdf import PdfWriter  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from config import Config  # noqa: E402
from extractor import (  # noqa: E402
    PdfExtractionError,
    compute_paper_article_id,
    compute_partial_sha256,
    markdown_to_sanitized_html,
    process_queued_pdf,
    resolve_mineru_executable,
    validate_tier,
)
from server import create_app  # noqa: E402
from watcher import PaperInboxWatcher, is_ignored_inbox_file  # noqa: E402


def _make_blank_pdf(path: Path, num_pages: int = 1, title: str = "", author: str = "") -> None:
    writer = PdfWriter()
    for _ in range(num_pages):
        writer.add_blank_page(width=612, height=792)
    meta = {}
    if title:
        meta["/Title"] = title
    if author:
        meta["/Author"] = author
    if meta:
        writer.add_metadata(meta)
    with path.open("wb") as handle:
        writer.write(handle)


class TestHashingAndTiers(unittest.TestCase):
    def test_partial_sha256_parity_with_rust_and_ts(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "sample.bin"
            data = bytes([42] * 90_000)
            p.write_bytes(data)

            got = compute_partial_sha256(p)

            h = hashlib.sha256()
            h.update(data[:65_536])
            h.update(data[-65_536:])
            h.update(struct.pack("<Q", len(data)))
            expected = h.hexdigest()[:16]
            self.assertEqual(got, expected)

    def test_partial_sha256_small_and_exact_64kb(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            small = Path(tmp) / "small.bin"
            small.write_bytes(b"hello world")
            expected_small = hashlib.sha256(
                b"hello world" + struct.pack("<Q", 11)
            ).hexdigest()[:16]
            self.assertEqual(compute_partial_sha256(small), expected_small)

            exact = Path(tmp) / "exact.bin"
            exact_bytes = b"A" * 65_536
            exact.write_bytes(exact_bytes)
            expected_exact = hashlib.sha256(
                exact_bytes + struct.pack("<Q", 65_536)
            ).hexdigest()[:16]
            self.assertEqual(compute_partial_sha256(exact), expected_exact)

    def test_paper_article_id_parity(self) -> None:
        partial = "0123456789abcdef"
        expected = hashlib.sha256(f"paper:{partial}".encode("utf-8")).hexdigest()[:16]
        self.assertEqual(compute_paper_article_id(partial), expected)

    def test_validate_tier_disallows_advanced(self) -> None:
        self.assertEqual(validate_tier(None), "flash")
        self.assertEqual(validate_tier("flash"), "flash")
        self.assertEqual(validate_tier("basic"), "basic")
        self.assertEqual(validate_tier("standard"), "standard")
        with self.assertRaises(PdfExtractionError) as ctx:
            validate_tier("advanced")
        self.assertEqual(ctx.exception.reason, "TIER_DISABLED")

    def test_resolve_mineru_executable_handles_symlinked_venv_python(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            real_dir = root / "homebrew" / "bin"
            real_dir.mkdir(parents=True)
            real_python = real_dir / "python3.12"
            real_python.write_text("", encoding="utf-8")

            venv_bin = root / "venv" / "bin"
            venv_bin.mkdir(parents=True)
            venv_python = venv_bin / "python"
            venv_python.symlink_to(real_python)

            mineru_kit = venv_bin / "mineru-kit"
            mineru_kit.write_text("#!/bin/sh\n", encoding="utf-8")
            mineru_kit.chmod(0o755)

            with mock.patch.object(sys, "executable", str(venv_python)), mock.patch.object(
                sys, "prefix", str(root / "venv")
            ):
                self.assertEqual(resolve_mineru_executable(), str(mineru_kit))


class TestSanitizationAndPipeline(unittest.TestCase):
    def test_markdown_to_sanitized_html_keeps_tables_and_strips_scripts(self) -> None:
        md = (
            "# Scaling Laws\n\n"
            "| Model | Loss |\n"
            "| --- | --- |\n"
            "| Tiny | 2.1 |\n\n"
            "```python\nprint('hi')\n```\n\n"
            '<script>alert("xss")</script>'
            '<p onclick="evil()" style="color:red">Safe text</p>'
            '<a href="https://arxiv.org/abs/2001.08361">arXiv</a>'
        )
        html = markdown_to_sanitized_html(md)
        self.assertIn("<table>", html)
        self.assertIn("<pre><code", html)
        self.assertNotIn("<script", html)
        self.assertNotIn("onclick", html)
        self.assertNotIn("style=", html)
        self.assertIn('rel="noopener noreferrer"', html)

    def test_process_queued_pdf_writes_article_and_crdt_event(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            config = Config(sync_root=Path(tmp))
            config.ensure_directories()

            pdf_path = config.paper_inbox_dir / "deadbeef12345678.pdf"
            _make_blank_pdf(pdf_path, num_pages=2, title="Fallback Title", author="Ada Lovelace")
            meta_path = config.paper_inbox_dir / "deadbeef12345678.meta.json"
            meta_path.write_text(
                json.dumps(
                    {
                        "originalName": "attention-is-all-you-need.pdf",
                        "tier": "flash",
                        "uploadedAt": 1700000000000,
                        "sourceDevice": "android",
                    }
                ),
                encoding="utf-8",
            )

            expected_partial = compute_partial_sha256(pdf_path)
            expected_id = compute_paper_article_id(expected_partial)

            def fake_popen(cmd, **_kwargs):
                out_idx = cmd.index("-o") + 1
                Path(cmd[out_idx]).write_text(
                    "# Attention Is All You Need\n\nTransformers dispense with recurrence entirely.\n",
                    encoding="utf-8",
                )
                proc = mock.Mock()
                proc.stdout = io.StringIO("Layout Predict: 100%\nExtracted 1 page\n")
                proc.wait.return_value = 0
                return proc

            with mock.patch("extractor.subprocess.Popen", side_effect=fake_popen):
                result = process_queued_pdf(pdf_path, config, mineru_bin="/usr/bin/mineru-kit")

            self.assertEqual(result.article["id"], expected_id)
            self.assertEqual(result.article["feedId"], "paper")
            self.assertEqual(result.article["sourceName"], "Research Papers")
            self.assertEqual(result.article["url"], "")
            self.assertEqual(result.article["title"], "Attention Is All You Need")
            self.assertEqual(result.article["author"], "Ada Lovelace")
            self.assertGreater(result.article["wordCount"], 0)

            self.assertTrue((config.articles_dir / f"{expected_id}.json").is_file())
            self.assertFalse(pdf_path.exists())
            self.assertTrue((config.processed_dir / "deadbeef12345678.pdf").is_file())
            self.assertTrue((config.processed_dir / "deadbeef12345678.meta.json").is_file())

            job_log_path = config.processed_dir / "deadbeef12345678.log"
            self.assertTrue(job_log_path.is_file())
            self.assertEqual(result.log_path, job_log_path)
            job_log_text = job_log_path.read_text(encoding="utf-8")
            self.assertIn("Layout Predict: 100%", job_log_text)
            self.assertIn("SUCCEEDED:", job_log_text)

            log_lines = config.state_log_path.read_text(encoding="utf-8").strip().splitlines()
            self.assertEqual(len(log_lines), 1)
            event = json.loads(log_lines[0])
            self.assertEqual(event["itemId"], expected_id)
            self.assertFalse(event["isDeleted"])

    def test_long_pdf_chunks_into_15_page_batches(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            config = Config(sync_root=Path(tmp))
            config.ensure_directories()

            pdf_path = config.paper_inbox_dir / "longpaper12345678.pdf"
            _make_blank_pdf(pdf_path, num_pages=40)

            chunk_calls: list[int] = []

            def fake_popen(cmd, **_kwargs):
                chunk_calls.append(len(chunk_calls) + 1)
                out_idx = cmd.index("-o") + 1
                idx = len(chunk_calls)
                heading = "# Long Survey Paper\n\n" if idx == 1 else ""
                Path(cmd[out_idx]).write_text(
                    f"{heading}Section {idx} content.\n",
                    encoding="utf-8",
                )
                proc = mock.Mock()
                proc.stdout = io.StringIO(f"Chunk {idx} ok\n")
                proc.wait.return_value = 0
                return proc

            with mock.patch("extractor.subprocess.Popen", side_effect=fake_popen):
                result = process_queued_pdf(pdf_path, config, mineru_bin="/usr/bin/mineru-kit")

            self.assertEqual(len(chunk_calls), 3)  # 15 + 15 + 10 pages
            self.assertIn("Section 1 content.", result.article["contentHtml"])
            self.assertIn("Section 3 content.", result.article["contentHtml"])
            job_log_text = (config.processed_dir / "longpaper12345678.log").read_text(encoding="utf-8")
            self.assertIn("Chunk 1 ok", job_log_text)
            self.assertIn("Chunk 3 ok", job_log_text)

    def test_corrupted_pdf_moves_to_failed_with_error_json(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            config = Config(sync_root=Path(tmp))
            config.ensure_directories()

            bad_pdf = config.paper_inbox_dir / "corrupt12345678.pdf"
            bad_pdf.write_bytes(b"not a valid pdf")
            bad_meta = config.paper_inbox_dir / "corrupt12345678.meta.json"
            bad_meta.write_text(json.dumps({"originalName": "broken.pdf", "tier": "flash"}))

            with self.assertRaises(PdfExtractionError) as ctx:
                process_queued_pdf(bad_pdf, config, mineru_bin="/usr/bin/mineru-kit")

            self.assertEqual(ctx.exception.reason, "CORRUPTED_PDF")
            self.assertFalse(bad_pdf.exists())
            self.assertTrue((config.failed_dir / "corrupt12345678.pdf").is_file())
            failed_log = config.failed_dir / "corrupt12345678.log"
            self.assertTrue(failed_log.is_file())
            self.assertIn("FAILED (CORRUPTED_PDF):", failed_log.read_text(encoding="utf-8"))
            err_json = json.loads(
                (config.failed_dir / "corrupt12345678.error.json").read_text(encoding="utf-8")
            )
            self.assertEqual(err_json["reason"], "CORRUPTED_PDF")
            self.assertEqual(err_json["originalName"], "broken.pdf")
            self.assertEqual(err_json["logFile"], str(failed_log))


class TestWatcherAndApi(unittest.TestCase):
    def test_ignored_inbox_files(self) -> None:
        self.assertTrue(is_ignored_inbox_file(Path("abc.pdf.tmp")))
        self.assertTrue(is_ignored_inbox_file(Path(".syncthing.abc.pdf.tmp")))
        self.assertTrue(is_ignored_inbox_file(Path(".DS_Store")))
        self.assertTrue(is_ignored_inbox_file(Path("abc.sync-conflict-20261210.pdf")))
        self.assertTrue(is_ignored_inbox_file(Path("abc.meta.json")))
        self.assertFalse(is_ignored_inbox_file(Path("abc1234567890def.pdf")))

    def test_fastapi_health_failed_and_retry(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            config = Config(sync_root=Path(tmp))
            config.ensure_directories()
            watcher = PaperInboxWatcher(config, mineru_bin="/usr/bin/mineru-kit")
            app = create_app(config=config, watcher=watcher, manage_watcher_lifecycle=False)
            client = TestClient(app)

            health = client.get("/health")
            self.assertEqual(health.status_code, 200)
            self.assertEqual(health.json()["status"], "ok")
            self.assertEqual(health.json()["concurrency"], 1)

            failed_pdf = config.failed_dir / "abcd1234ef567890.pdf"
            _make_blank_pdf(failed_pdf, num_pages=1)
            (config.failed_dir / "abcd1234ef567890.meta.json").write_text(
                json.dumps({"originalName": "scan.pdf", "tier": "flash"}),
                encoding="utf-8",
            )
            (config.failed_dir / "abcd1234ef567890.error.json").write_text(
                json.dumps({"partialHash": "abcd1234ef567890", "reason": "MINERU_FAILED", "error": "boom"}),
                encoding="utf-8",
            )
            (config.failed_dir / "abcd1234ef567890.log").write_text(
                "previous failure output\n",
                encoding="utf-8",
            )

            log_resp = client.get("/logs/abcd1234ef567890")
            self.assertEqual(log_resp.status_code, 200)
            self.assertIn("previous failure output", log_resp.text)

            failed_resp = client.get("/failed")
            self.assertEqual(failed_resp.status_code, 200)
            self.assertEqual(len(failed_resp.json()["failed"]), 1)

            bad_retry = client.post("/retry/invalid!hash")
            self.assertEqual(bad_retry.status_code, 400)
            traversal_retry = client.post("/retry/..%2Fetc")
            self.assertIn(traversal_retry.status_code, (400, 404))

            retry_resp = client.post("/retry/abcd1234ef567890")
            self.assertEqual(retry_resp.status_code, 200)
            self.assertEqual(retry_resp.json()["tier"], "basic")
            self.assertTrue((config.paper_inbox_dir / "abcd1234ef567890.pdf").is_file())
            self.assertTrue((config.paper_inbox_dir / "abcd1234ef567890.log.tmp").is_file())
            self.assertFalse((config.failed_dir / "abcd1234ef567890.error.json").exists())


if __name__ == "__main__":
    unittest.main()
