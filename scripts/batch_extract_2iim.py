#!/usr/bin/env python3
"""
Historical batch extractor for Bharath's Curated Reading List (2IIM).

Discovers all weekly posts and genre hub pages, resolves shortened URLs,
routes paywalled domains through Freedium (freedium-mirror.cfd), extracts
clean sanitized HTML, and writes an isolated archive into <syncRoot>/blogs/.

Usage:
  pip install requests beautifulsoup4 trafilatura nh3
  python3 scripts/batch_extract_2iim.py --sync-root ~/Sync/rss-sync
  python3 scripts/batch_extract_2iim.py --sync-root ~/Sync/rss-sync --max-pages 1
"""

import argparse
import concurrent.futures
import hashlib
import json
import os
import re
import threading
import time
from collections import Counter
from pathlib import Path
from typing import Any
from urllib.parse import parse_qsl, urlencode, urljoin, urlparse, urlunparse

import requests
import trafilatura
from bs4 import BeautifulSoup

try:
    import nh3
except ImportError:
    nh3 = None  # type: ignore[assignment]

HUB_URL = "https://online.2iim.com/cat-exam/blogs/bharaths-curated-reading-list-for-cat-exam-2-2/"
TAG_ARCHIVE_BASE = "https://online.2iim.com/cat-exam/blogs/tag/bharaths-curated-reading-list/"
FREEDIUM_BASE = "https://freedium-mirror.cfd/"

HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
    )
}

IGNORED_DOMAINS = {
    "online.2iim.com",
    "2iim.com",
    "facebook.com",
    "instagram.com",
    "twitter.com",
    "x.com",
    "youtube.com",
    "youtu.be",
    "t.me",
    "telegram.me",
    "linkedin.com",
    "whatsapp.com",
    "wa.me",
    "play.google.com",
    "apps.apple.com",
    "quora.com",
}

SHORTENER_DOMAINS = {
    "bit.ly",
    "bbc.in",
    "tinyurl.com",
    "t.co",
    "ow.ly",
    "buff.ly",
    "goo.gl",
    "nyti.ms",
    "econ.st",
    "wapo.st",
    "theatln.tc",
}

FREEDIUM_DOMAINS = {
    "medium.com",
    "nytimes.com",
    "washingtonpost.com",
    "bloomberg.com",
    "reuters.com",
    "economist.com",
    "ft.com",
}

ALLOWED_HTML_TAGS = {
    "h2",
    "h3",
    "h4",
    "p",
    "ul",
    "ol",
    "li",
    "blockquote",
    "pre",
    "code",
    "strong",
    "em",
    "a",
    "table",
    "thead",
    "tbody",
    "tr",
    "th",
    "td",
    "br",
}

ALLOWED_HTML_ATTRIBUTES: dict[str, set[str]] = {
    "a": {"href", "title"},
}

RAW_URL_RE = re.compile(r"https?://[^\s<>\"')\]}]+")
TRACKING_PARAMS = {
    "utm_source",
    "utm_medium",
    "utm_campaign",
    "utm_term",
    "utm_content",
    "fbclid",
    "gclid",
    "mc_cid",
    "mc_eid",
}
YEAR_RE = re.compile(r"\b(20\d{2})\b")

FREEDIUM_SOFT_ERROR_PATTERNS = (
    "unable to fetch",
    "failed to fetch",
    "cloudflare",
    "just a moment",
    "article not found",
    "access denied",
    "403 forbidden",
    "404 not found",
    "something went wrong",
)

FREEDIUM_SEMAPHORE = threading.Semaphore(2)
FREEDIUM_LAST_REQUEST_LOCK = threading.Lock()
FREEDIUM_LAST_REQUEST_AT = 0.0
FREEDIUM_MIN_DELAY_S = 0.5


def get_session() -> requests.Session:
    s = requests.Session()
    s.headers.update(HEADERS)
    return s


def canonicalize_url(url: str) -> str:
    url = url.strip().rstrip(".,;:!?")
    parsed = urlparse(url)
    clean_qs = [
        (k, v)
        for k, v in parse_qsl(parsed.query)
        if k.lower() not in TRACKING_PARAMS
    ]
    return urlunparse(
        (
            parsed.scheme.lower() or "https",
            parsed.netloc.lower(),
            parsed.path.rstrip("/") or "/",
            "",
            urlencode(clean_qs),
            "",
        )
    )


def compute_blog_id(canonical_url: str) -> str:
    return hashlib.sha256(canonical_url.encode("utf-8")).hexdigest()[:16]


def domain_of(url: str) -> str:
    return urlparse(url).netloc.lower().removeprefix("www.")


def is_ignored(url: str) -> bool:
    d = domain_of(url)
    if not d:
        return True
    return any(d == ig or d.endswith("." + ig) for ig in IGNORED_DOMAINS)


def needs_freedium(url: str) -> bool:
    d = domain_of(url)
    return any(d == fd or d.endswith("." + fd) for fd in FREEDIUM_DOMAINS)


def infer_genre(source_post_url: str) -> str:
    slug = urlparse(source_post_url).path.lower()
    if any(kw in slug for kw in ("psychology", "philosophy")):
        return "Psychology & Philosophy"
    if any(kw in slug for kw in ("technology", "science")):
        return "Science & Tech"
    if any(kw in slug for kw in ("economy", "business")):
        return "Economy & Business"
    if any(kw in slug for kw in ("politics", "society")):
        return "Politics & Society"
    if any(kw in slug for kw in ("humans", "history")):
        return "Culture & History"
    if any(kw in slug for kw in ("fiction", "literature")):
        return "Literature & Fiction"
    return "Weekly Archive"


def infer_year(source_post_url: str) -> int | None:
    match = YEAR_RE.search(source_post_url)
    if not match:
        return None
    year = int(match.group(1))
    if 2010 <= year <= 2035:
        return year
    return None


def strip_url_noise(url: str) -> str:
    return url.split("#", 1)[0].split("?", 1)[0].strip()


def sanitize_html(dirty_html: str) -> str:
    if nh3 is not None:
        return nh3.clean(
            dirty_html,
            tags=ALLOWED_HTML_TAGS,
            attributes=ALLOWED_HTML_ATTRIBUTES,
            link_rel="noopener noreferrer",
        )
    # Fallback when nh3 is not installed
    soup = BeautifulSoup(dirty_html, "html.parser")
    for tag in soup.find_all(["script", "style", "iframe", "object", "embed", "form", "input"]):
        tag.decompose()
    for tag in soup.find_all(True):
        if tag.name not in ALLOWED_HTML_TAGS:
            tag.unwrap()
            continue
        allowed_attrs = ALLOWED_HTML_ATTRIBUTES.get(tag.name, set())
        for attr in list(tag.attrs.keys()):
            if attr not in allowed_attrs:
                del tag.attrs[attr]
    return str(soup)


def atomic_write_json(target_path: Path, data: Any) -> None:
    target_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = target_path.with_suffix(target_path.suffix + ".tmp")
    payload = json.dumps(data, indent=2, ensure_ascii=False)
    with open(tmp_path, "w", encoding="utf-8") as f:
        f.write(payload)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp_path, target_path)


def discover_2iim_pages(session: requests.Session, max_archive_pages: int | None) -> list[str]:
    """Collect weekly post URLs from the tag archive + genre pages linked from the hub."""
    post_urls: set[str] = set()

    page_num = 1
    while max_archive_pages is None or page_num <= max_archive_pages:
        url = TAG_ARCHIVE_BASE if page_num == 1 else f"{TAG_ARCHIVE_BASE}page/{page_num}/"
        try:
            resp = session.get(url, timeout=15)
        except requests.RequestException as e:
            print(f"[warn] Failed to fetch tag archive page {page_num}: {e}")
            break
        if resp.status_code == 404:
            break
        if not resp.ok:
            print(f"[warn] Unexpected HTTP {resp.status_code} on tag archive page {page_num}")
            break
        soup = BeautifulSoup(resp.text, "html.parser")
        found_on_page = 0
        for a in soup.select("h2.entry-title a[href], article a.more-link[href], .entry-title a[href]"):
            href = strip_url_noise(urljoin(url, a["href"]))
            if "online.2iim.com/cat-exam/blogs/" in href:
                post_urls.add(href)
                found_on_page += 1
        if found_on_page == 0:
            break
        page_num += 1
        time.sleep(0.3)

    # Check hub page for linked genre / topic lists
    try:
        resp = session.get(HUB_URL, timeout=15)
        if resp.ok:
            post_urls.add(strip_url_noise(HUB_URL))
            soup = BeautifulSoup(resp.text, "html.parser")
            content = soup.select_one(".entry-content") or soup
            for a in content.select("a[href]"):
                href = strip_url_noise(urljoin(HUB_URL, a["href"]))
                if "online.2iim.com/cat-exam/blogs/" in href and any(
                    kw in href.lower()
                    for kw in (
                        "reading-list",
                        "curated",
                        "psychology",
                        "philosophy",
                        "technology",
                        "science",
                        "humans",
                        "history",
                        "politics",
                        "society",
                        "economy",
                        "business",
                        "fiction",
                        "literature",
                    )
                ):
                    post_urls.add(href)
    except requests.RequestException as e:
        print(f"[warn] Could not fetch hub page: {e}")

    return sorted(post_urls)


def extract_outbound_links(session: requests.Session, post_url: str) -> list[dict[str, str]]:
    """Extract both <a href> and plain-text URLs inside .entry-content."""
    try:
        resp = session.get(post_url, timeout=15)
        resp.raise_for_status()
    except requests.RequestException as e:
        print(f"[warn] Failed to fetch 2IIM post {post_url}: {e}")
        return []

    soup = BeautifulSoup(resp.text, "html.parser")
    content = soup.select_one(".entry-content") or soup.select_one("article") or soup
    found: dict[str, dict[str, str]] = {}

    for a in content.select("a[href]"):
        href = a["href"].strip()
        if not href.startswith(("http://", "https://")) or is_ignored(href):
            continue
        label = a.get_text(" ", strip=True)
        found[href] = {
            "raw_url": href,
            "anchor_text": label[:180],
            "source_post": post_url,
        }

    for match in RAW_URL_RE.findall(content.get_text("\n")):
        cleaned = match.rstrip(".,;:!?")
        if is_ignored(cleaned) or cleaned in found:
            continue
        found[cleaned] = {
            "raw_url": cleaned,
            "anchor_text": "",
            "source_post": post_url,
        }

    return list(found.values())


def resolve_url(item: dict[str, str]) -> dict[str, str]:
    """Resolve shorteners / redirects to canonical URL."""
    raw = item["raw_url"]
    if domain_of(raw) not in SHORTENER_DOMAINS:
        item["canonical_url"] = canonicalize_url(raw)
        item["resolve_status"] = "direct"
        return item

    try:
        r = requests.head(raw, headers=HEADERS, allow_redirects=True, timeout=10)
        if r.status_code >= 400 or domain_of(r.url) in SHORTENER_DOMAINS:
            r = requests.get(raw, headers=HEADERS, allow_redirects=True, timeout=12, stream=True)
            r.close()
        item["canonical_url"] = canonicalize_url(r.url)
        item["resolve_status"] = f"http_{r.status_code}"
    except requests.RequestException as e:
        item["canonical_url"] = canonicalize_url(raw)
        item["resolve_status"] = f"error:{type(e).__name__}"
    return item


def _throttle_freedium() -> None:
    global FREEDIUM_LAST_REQUEST_AT
    with FREEDIUM_LAST_REQUEST_LOCK:
        now = time.monotonic()
        elapsed = now - FREEDIUM_LAST_REQUEST_AT
        if elapsed < FREEDIUM_MIN_DELAY_S:
            time.sleep(FREEDIUM_MIN_DELAY_S - elapsed)
        FREEDIUM_LAST_REQUEST_AT = time.monotonic()


def parse_freedium_html(html: str, fallback_title: str) -> tuple[str, str, str, int, str | None]:
    """
    Parse HTML from Freedium (Freedium-cfd/web).
    Returns (title, author, clean_html, word_count, error_reason).
    """
    soup = BeautifulSoup(html, "html.parser")
    body_text_lower = soup.get_text(" ", strip=True).lower()
    if len(body_text_lower) < 400 and any(p in body_text_lower for p in FREEDIUM_SOFT_ERROR_PATTERNS):
        return "", "", "", 0, "freedium_soft_error"

    main = soup.select_one("div.main-content") or soup.select_one(".prose")
    if main is None:
        return "", "", "", 0, "freedium_missing_content"

    # Strip Freedium wrapper chrome
    for chrome in main.select("nav, header, footer, dialog, .report-problem, script, style"):
        chrome.decompose()

    for node in list(main.find_all(["p", "div", "span", "aside"])):
        text = node.get_text(" ", strip=True)
        if "freedium has served over" in text.lower():
            node.decompose()

    title_el = soup.select_one("h1")
    title = (title_el.get_text(" ", strip=True) if title_el else fallback_title).strip()
    author_el = soup.select_one('meta[name="author"]')
    author = (author_el.get("content", "") if author_el else "").strip()

    clean_html = sanitize_html(str(main))
    plain_text = BeautifulSoup(clean_html, "html.parser").get_text(" ", strip=True)
    word_count = len(plain_text.split())
    return title, author, clean_html, word_count, None


def fetch_and_extract_article(
    item: dict[str, str],
    items_dir: Path,
    min_words: int = 250,
) -> dict[str, Any]:
    url = item["canonical_url"]
    blog_id = compute_blog_id(url)
    item_path = items_dir / f"{blog_id}.json"
    source_post_url = item["source_post"]
    genre = infer_genre(source_post_url)
    published_year = infer_year(source_post_url)
    domain = domain_of(url)
    use_freedium = needs_freedium(url)

    # Resume support: skip fetching if already on disk
    if item_path.exists():
        try:
            with open(item_path, "r", encoding="utf-8") as f:
                existing = json.load(f)
            plain_text = BeautifulSoup(existing.get("contentHtml", ""), "html.parser").get_text(" ", strip=True)
            summary = plain_text[:300].strip()
            entry: dict[str, Any] = {
                "id": blog_id,
                "title": existing.get("title") or item["anchor_text"] or domain,
                "url": url,
                "domain": domain,
                "author": existing.get("author", ""),
                "summary": summary,
                "wordCount": existing.get("wordCount", len(plain_text.split())),
                "genre": genre,
                "sourcePostUrl": source_post_url,
                "fetchedViaFreedium": use_freedium,
                "fetchedAt": existing.get("fetchedAt", int(time.time() * 1000)),
            }
            if published_year is not None:
                entry["publishedYear"] = published_year
            return {"status": "cached", "entry": entry}
        except (OSError, json.JSONDecodeError):
            pass

    try:
        if use_freedium:
            fetch_url = f"{FREEDIUM_BASE}{url}"
            with FREEDIUM_SEMAPHORE:
                _throttle_freedium()
                resp = requests.get(fetch_url, headers=HEADERS, timeout=20)
        else:
            resp = requests.get(url, headers=HEADERS, timeout=15)

        if resp.status_code == 404:
            return {"status": "fail", "reason": "dead_404", "url": url, "domain": domain, "sourcePostUrl": source_post_url}
        if resp.status_code in (401, 403, 429):
            return {"status": "fail", "reason": f"blocked_{resp.status_code}", "url": url, "domain": domain, "sourcePostUrl": source_post_url}
        if not resp.ok:
            return {"status": "fail", "reason": f"http_{resp.status_code}", "url": url, "domain": domain, "sourcePostUrl": source_post_url}

        if use_freedium:
            title, author, clean_html, word_count, err_reason = parse_freedium_html(
                resp.text, item["anchor_text"] or domain
            )
            if err_reason:
                return {"status": "fail", "reason": err_reason, "url": url, "domain": domain, "sourcePostUrl": source_post_url}
        else:
            extracted_html = trafilatura.extract(
                resp.text,
                url=url,
                output_format="html",
                include_tables=True,
                include_comments=False,
            )
            if not extracted_html:
                return {"status": "fail", "reason": "parse_empty", "url": url, "domain": domain, "sourcePostUrl": source_post_url}

            metadata = trafilatura.extract_metadata(resp.text, default_url=url)
            title = (
                (metadata.title if metadata and metadata.title else None)
                or item["anchor_text"]
                or domain
            ).strip()
            author = (metadata.author if metadata and metadata.author else "").strip()
            clean_html = sanitize_html(extracted_html)
            plain_text = BeautifulSoup(clean_html, "html.parser").get_text(" ", strip=True)
            word_count = len(plain_text.split())

        if word_count < min_words:
            return {
                "status": "fail",
                "reason": "stub_or_paywall",
                "wordCount": word_count,
                "url": url,
                "domain": domain,
                "sourcePostUrl": source_post_url,
            }

        plain_text = BeautifulSoup(clean_html, "html.parser").get_text(" ", strip=True)
        summary = plain_text[:300].strip()
        fetched_at = int(time.time() * 1000)

        content_payload = {
            "id": blog_id,
            "title": title,
            "url": url,
            "author": author,
            "sourceName": f"2IIM Blogs — {genre}",
            "contentHtml": clean_html,
            "wordCount": word_count,
            "fetchedAt": fetched_at,
        }
        atomic_write_json(item_path, content_payload)

        index_entry: dict[str, Any] = {
            "id": blog_id,
            "title": title,
            "url": url,
            "domain": domain,
            "author": author,
            "summary": summary,
            "wordCount": word_count,
            "genre": genre,
            "sourcePostUrl": source_post_url,
            "fetchedViaFreedium": use_freedium,
            "fetchedAt": fetched_at,
        }
        if published_year is not None:
            index_entry["publishedYear"] = published_year

        return {"status": "ok", "entry": index_entry}
    except requests.Timeout:
        return {"status": "fail", "reason": "timeout", "url": url, "domain": domain, "sourcePostUrl": source_post_url}
    except requests.RequestException as e:
        return {
            "status": "fail",
            "reason": f"net_error:{type(e).__name__}",
            "url": url,
            "domain": domain,
            "sourcePostUrl": source_post_url,
        }


def main() -> None:
    parser = argparse.ArgumentParser(description="Batch-extract Bharath's 2IIM Reading List into <syncRoot>/blogs/")
    parser.add_argument(
        "--sync-root",
        default=os.path.expanduser("~/Sync/rss-sync"),
        help="Path to Syncthing root directory (default: ~/Sync/rss-sync)",
    )
    parser.add_argument(
        "--max-pages",
        type=int,
        default=0,
        help="Max tag archive pages to crawl (0 = all until 404)",
    )
    parser.add_argument("--workers", type=int, default=8, help="Concurrent worker threads")
    parser.add_argument("--min-words", type=int, default=250, help="Minimum word count to accept an article")
    args = parser.parse_args()

    if nh3 is None:
        print("[warn] nh3 is not installed; falling back to BeautifulSoup sanitizer. Install with: pip install nh3")

    sync_root = Path(os.path.expanduser(args.sync_root))
    blogs_dir = sync_root / "blogs"
    items_dir = blogs_dir / "items"
    index_path = blogs_dir / "index.json"
    failures_path = blogs_dir / "batch_failures.json"
    items_dir.mkdir(parents=True, exist_ok=True)

    session = get_session()
    max_pages = None if args.max_pages <= 0 else args.max_pages
    print(f"1) Discovering 2IIM posts (max_pages={'all' if max_pages is None else max_pages})...")
    post_urls = discover_2iim_pages(session, max_pages)
    print(f"   Found {len(post_urls)} 2IIM post/genre URLs.")

    print("2) Extracting outbound article links...")
    raw_items: list[dict[str, str]] = []
    for idx, purl in enumerate(post_urls, 1):
        links = extract_outbound_links(session, purl)
        raw_items.extend(links)
        if idx % 10 == 0 or idx == len(post_urls):
            print(f"   Scanned {idx}/{len(post_urls)} posts -> {len(raw_items)} raw links")
        time.sleep(0.2)

    print("3) Resolving shorteners & deduplicating...")
    with concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as pool:
        resolved = list(pool.map(resolve_url, raw_items))

    deduped: dict[str, dict[str, str]] = {}
    for item in resolved:
        cu = item["canonical_url"]
        if not is_ignored(cu) and cu not in deduped:
            deduped[cu] = item
    unique_items = list(deduped.values())
    print(f"   {len(raw_items)} raw links -> {len(unique_items)} unique canonical articles.")

    print(f"4) Fetching & extracting into {items_dir}...")
    entries: dict[str, dict[str, Any]] = {}
    failures: list[dict[str, Any]] = []
    status_counts: Counter[str] = Counter()

    def worker(it: dict[str, str]) -> dict[str, Any]:
        return fetch_and_extract_article(it, items_dir, min_words=args.min_words)

    with concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as pool:
        for res in pool.map(worker, unique_items):
            status = res["status"]
            if status in ("ok", "cached"):
                status_counts[status] += 1
                entry = res["entry"]
                entries[entry["id"]] = entry
            else:
                reason = res.get("reason", "unknown")
                status_counts[reason] += 1
                failures.append(res)

    # Preserve previously indexed entries when running partial updates (--max-pages 1)
    if index_path.exists():
        try:
            with open(index_path, "r", encoding="utf-8") as f:
                existing_index = json.load(f)
            if isinstance(existing_index, list):
                for existing_entry in existing_index:
                    eid = existing_entry.get("id")
                    if eid and eid not in entries and (items_dir / f"{eid}.json").exists():
                        entries[eid] = existing_entry
        except (OSError, json.JSONDecodeError):
            pass

    sorted_entries = sorted(
        entries.values(),
        key=lambda e: (-(e.get("publishedYear") or 0), (e.get("title") or "").lower()),
    )
    atomic_write_json(index_path, sorted_entries)
    atomic_write_json(failures_path, failures)

    print("\n=== Batch Extract Summary ===")
    print(f"2IIM posts scanned : {len(post_urls)}")
    print(f"Unique articles    : {len(unique_items)}")
    print(f"Index total        : {len(sorted_entries)}")
    print(f"Failures logged    : {len(failures)} -> {failures_path}")
    for status, count in status_counts.most_common():
        print(f"  {status:26s} {count}")


if __name__ == "__main__":
    main()
