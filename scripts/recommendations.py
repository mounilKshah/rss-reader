#!/usr/bin/env python3
"""
Personalized Recommendation Engine (2IIM Blogs + tdd.cat Digest)

Local-first, continuously learning recommendation engine on top of frozen
BAAI/bge-base-en-v1.5 card embeddings, LinUCB contextual bandit, and
cluster-level Beta Thompson Sampling.

Usage:
    python3 scripts/recommendations.py --sync-root /path/to/rss-sync --mode rebuild
    python3 scripts/recommendations.py --sync-root /path/to/rss-sync --mode ingest
    python3 scripts/recommendations.py --sync-root /path/to/rss-sync --mode retrain
"""

from __future__ import annotations

import argparse
import glob
import hashlib
import json
import math
import os
import re
import sys
import time
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

try:
    import numpy as np  # type: ignore
except ImportError:  # pragma: no cover - graceful error message for CLI
    np = None  # type: ignore

MODEL_NAME = "BAAI/bge-base-en-v1.5"
MANIFEST_VERSION = 1
ACTIVE_MIX_SIZE = 13
RESERVE_POOL_SIZE = 40
TDD_RETENTION_DAYS = 14
PCA_DIMS = 12
LINUCB_LAMBDA = 1.0
LINUCB_ALPHA = 0.25
FORGETTING_GAMMA = 0.995
NEG_PENALTY_GAMMA = 0.8
MMR_ALPHA = 0.72
MAX_PER_CLUSTER = 2
MAX_PER_DOMAIN = 2
WORDS_PER_MINUTE = 220.0

SOURCE_TARGETS_ACTIVE = {"2iim": 3, "tdd": 10}
SOURCE_TARGETS_RESERVE = {"2iim": 10, "tdd": 30}
BUCKET_TARGETS_ACTIVE = {"core": 5, "adjacent": 5, "explore": 3}
BUCKET_TARGETS_RESERVE = {"core": 14, "adjacent": 14, "explore": 12}


@dataclass
class CandidateItem:
    id: string_type
    source_group: str  # "2iim" | "tdd"
    source_type: str   # "2iim-archive" | "2iim-weekly" | "tdd-digest"
    title: str
    url: str
    domain: str
    blurb: str = ""
    genre_or_cluster: str = "General"
    word_count: Optional[int] = None
    digest_date: Optional[str] = None
    needs_freedium: bool = False
    published_ts: float = 0.0
    extra: Dict[str, Any] = field(default_factory=dict)

    @property
    def card_text(self) -> str:
        genre_prefix = (
            f"{self.genre_or_cluster}. "
            if self.genre_or_cluster and self.genre_or_cluster != "General"
            else ""
        )
        return f"{self.title}. Source: {self.domain}. {genre_prefix}{self.blurb}".strip()


string_type = str


def atomic_write_json(path: Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = path.with_suffix(path.suffix + ".tmp")
    with open(tmp_path, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False, indent=2)
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp_path, path)


def atomic_save_npy(path: Path, arr: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = path.with_suffix(path.suffix + ".tmp")
    with open(tmp_path, "wb") as fh:
        np.save(fh, arr)
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp_path, path)


def ensure_stignore_ml(sync_root: Path) -> None:
    stignore = sync_root / ".stignore"
    if not stignore.exists():
        stignore.write_text("ml/\n*.tmp\n", encoding="utf-8")
        return
    content = stignore.read_text(encoding="utf-8")
    if not re.search(r"(?m)^ml/?$", content):
        suffix = "" if content.endswith("\n") or not content else "\n"
        stignore.write_text(content + suffix + "ml/\n", encoding="utf-8")


def parse_digest_date_ts(date_str: Optional[str]) -> float:
    if not date_str:
        return 0.0
    try:
        dt = datetime.strptime(date_str, "%Y-%m-%d").replace(tzinfo=timezone.utc)
        return dt.timestamp() * 1000.0
    except ValueError:
        return 0.0


def load_candidates(sync_root: Path, now_ms: Optional[float] = None) -> List[CandidateItem]:
    now_dt = (
        datetime.fromtimestamp(now_ms / 1000.0, tz=timezone.utc)
        if now_ms is not None
        else datetime.now(tz=timezone.utc)
    )
    cutoff_date = (now_dt - timedelta(days=TDD_RETENTION_DAYS)).strftime("%Y-%m-%d")
    items_by_id: Dict[str, CandidateItem] = {}

    # 1. 2IIM Blogs Archive (blogs/index.json)
    blogs_index_path = sync_root / "blogs" / "index.json"
    if blogs_index_path.exists():
        try:
            raw_index = json.loads(blogs_index_path.read_text(encoding="utf-8"))
            if isinstance(raw_index, list):
                for entry in raw_index:
                    item_id = entry.get("id")
                    url = entry.get("url")
                    title = entry.get("title")
                    if not item_id or not url or not title:
                        continue
                    items_by_id[item_id] = CandidateItem(
                        id=str(item_id),
                        source_group="2iim",
                        source_type="2iim-archive",
                        title=str(title),
                        url=str(url),
                        domain=str(entry.get("domain") or ""),
                        blurb=str(entry.get("summary") or "")[:300],
                        genre_or_cluster=str(entry.get("genre") or "General"),
                        word_count=int(entry["wordCount"]) if entry.get("wordCount") else None,
                        needs_freedium=bool(entry.get("fetchedViaFreedium", False)),
                        published_ts=float(entry.get("fetchedAt") or 0),
                    )
        except (OSError, json.JSONDecodeError):
            pass

    # 2. 2IIM Weekly lists (blogs/weekly/*.json)
    weekly_dir = sync_root / "blogs" / "weekly"
    if weekly_dir.is_dir():
        for file_path in sorted(weekly_dir.glob("*.json")):
            try:
                post = json.loads(file_path.read_text(encoding="utf-8"))
                pub_ts = float(post.get("publishedAt") or post.get("fetchedAt") or 0)
                for link in post.get("links", []):
                    item_id = link.get("id")
                    url = link.get("url")
                    title = link.get("title")
                    if not item_id or not url or not title:
                        continue
                    if item_id in items_by_id:
                        continue
                    items_by_id[item_id] = CandidateItem(
                        id=str(item_id),
                        source_group="2iim",
                        source_type="2iim-weekly",
                        title=str(title),
                        url=str(url),
                        domain=str(link.get("domain") or ""),
                        blurb="",
                        genre_or_cluster="Weekly Archive",
                        needs_freedium=bool(link.get("needsFreedium", False)),
                        published_ts=pub_ts,
                    )
            except (OSError, json.JSONDecodeError):
                continue

    # 3. tdd.cat Digest files (digests/tdd_*.json) within 14-day retention
    digests_dir = sync_root / "digests"
    if digests_dir.is_dir():
        for file_path in sorted(digests_dir.glob("tdd_*.json")):
            try:
                day = json.loads(file_path.read_text(encoding="utf-8"))
                date_str = str(day.get("date") or "")
                if date_str and date_str < cutoff_date:
                    continue
                day_ts = parse_digest_date_ts(date_str) or float(day.get("fetchedAt") or 0)
                for entry in day.get("items", []):
                    item_id = entry.get("id")
                    url = entry.get("url")
                    title = entry.get("title")
                    if not item_id or not url or not title:
                        continue
                    items_by_id[item_id] = CandidateItem(
                        id=str(item_id),
                        source_group="tdd",
                        source_type="tdd-digest",
                        title=str(title),
                        url=str(url),
                        domain=str(entry.get("domain") or ""),
                        blurb=str(entry.get("blurb") or "")[:300],
                        genre_or_cluster="Tech Digest",
                        digest_date=date_str or None,
                        published_ts=day_ts,
                    )
            except (OSError, json.JSONDecodeError):
                continue

    return list(items_by_id.values())


def load_state_events(sync_root: Path) -> List[Dict[str, Any]]:
    state_dir = sync_root / "state"
    events: List[Dict[str, Any]] = []
    if not state_dir.is_dir():
        return events
    for file_path in sorted(state_dir.glob("*.ndjson")):
        try:
            with open(file_path, "r", encoding="utf-8") as fh:
                for line in fh:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        obj = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if isinstance(obj, dict) and isinstance(obj.get("ts"), (int, float)):
                        events.append(obj)
        except OSError:
            continue
    events.sort(key=lambda e: e["ts"])
    return events


def load_session_durations(sync_root: Path) -> Dict[str, float]:
    """Maps itemId -> total active reading seconds from sessions/*.ndjson."""
    sessions_dir = sync_root / "sessions"
    durations: Dict[str, float] = {}
    if not sessions_dir.is_dir():
        return durations
    for file_path in sorted(sessions_dir.glob("*.ndjson")):
        try:
            with open(file_path, "r", encoding="utf-8") as fh:
                for line in fh:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        obj = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    item_id = obj.get("itemId")
                    dur = obj.get("durationSec")
                    if isinstance(item_id, str) and isinstance(dur, (int, float)) and dur > 0:
                        durations[item_id] = durations.get(item_id, 0.0) + float(dur)
        except OSError:
            continue
    return durations


def compute_reward_signals(
    events: Sequence[Dict[str, Any]],
    session_durations: Dict[str, float],
    items_by_id: Dict[str, CandidateItem],
) -> Tuple[List[Tuple[str, float, float]], set[str], set[str], Dict[str, Dict[str, int]], Dict[str, Dict[str, int]]]:
    """
    Returns:
      - signals: list of (item_id, reward, ts)
      - positive_ids: set of item ids with reward >= 0.4
      - negative_ids: set of item ids with explicit negative signal
      - bucket_metrics: shown/engaged counts per bucket
      - source_metrics: shown/engaged counts per source_group
    """
    signals: List[Tuple[str, float, float]] = []
    positive_ids: set[str] = set()
    negative_ids: set[str] = set()
    impression_days: Dict[str, set[str]] = {}
    engaged_ids: set[str] = set()
    bucket_metrics = {b: {"shown": 0, "engaged": 0} for b in ("core", "adjacent", "explore")}
    source_metrics = {s: {"shown": 0, "engaged": 0} for s in ("2iim", "tdd")}

    for ev in events:
        item_id = ev.get("itemId") or ev.get("articleId")
        if not isinstance(item_id, str) or not item_id:
            continue
        ts = float(ev.get("ts", 0))
        ev_type = ev.get("eventType") or "state"
        rec_bucket = ev.get("recBucket")
        rec_source = ev.get("recSourceGroup")

        if ev_type == "rec_impression":
            day_key = datetime.fromtimestamp(ts / 1000.0, tz=timezone.utc).strftime("%Y-%m-%d")
            impression_days.setdefault(item_id, set()).add(day_key)
            if rec_bucket in bucket_metrics:
                bucket_metrics[rec_bucket]["shown"] += 1
            if rec_source in source_metrics:
                source_metrics[rec_source]["shown"] += 1
            continue

        if ev_type == "rec_open":
            if item_id not in engaged_ids:
                engaged_ids.add(item_id)
                if rec_bucket in bucket_metrics:
                    bucket_metrics[rec_bucket]["engaged"] += 1
                if rec_source in source_metrics:
                    source_metrics[rec_source]["engaged"] += 1
            continue

        if ev_type == "rec_feedback":
            fb = ev.get("recFeedback")
            if fb == "more":
                signals.append((item_id, 0.9, ts))
                positive_ids.add(item_id)
            elif fb == "less":
                signals.append((item_id, -1.0, ts))
                negative_ids.add(item_id)
            continue

        # Standard reading state event
        if ev.get("isNotInterested") or ev.get("notInterested") or ev.get("digestHidden"):
            signals.append((item_id, -1.0, ts))
            negative_ids.add(item_id)
            continue

        read_pct = float(ev.get("readPercentage") or 0)
        active_sec = session_durations.get(item_id, 0.0)
        item = items_by_id.get(item_id)
        est_sec = (
            (item.word_count / WORDS_PER_MINUTE) * 60.0
            if item and item.word_count and item.word_count > 0
            else 180.0
        )

        if read_pct >= 75 or (est_sec > 0 and active_sec >= 0.4 * est_sec):
            signals.append((item_id, 1.0, ts))
            positive_ids.add(item_id)
        elif ev.get("isSaved"):
            signals.append((item_id, 0.8, ts))
            positive_ids.add(item_id)
        elif active_sec > 30 and 25 <= read_pct < 75:
            signals.append((item_id, 0.4, ts))
            positive_ids.add(item_id)
        elif ev.get("isArchived") and active_sec < 15:
            signals.append((item_id, -0.1, ts))

    # Ignored impressions across 3+ separate days
    for item_id, days in impression_days.items():
        if len(days) >= 3 and item_id not in engaged_ids and item_id not in positive_ids:
            signals.append((item_id, -0.15, time.time() * 1000.0))

    return signals, positive_ids, negative_ids, bucket_metrics, source_metrics


def hash_embed_texts(texts: Sequence[str], dim: int = 128) -> Any:
    """
    Lightweight deterministic bag-of-trigrams/words L2-normalized embedding fallback
    used when sentence-transformers isn't installed in the local Python runtime.
    """
    vecs = np.zeros((len(texts), dim), dtype=np.float32)
    for row_idx, text in enumerate(texts):
        tokens = re.findall(r"[a-z0-9]{2,}", text.lower())
        for tok in tokens:
            h = int(hashlib.blake2b(tok.encode("utf-8"), digest_size=4).hexdigest(), 16)
            bucket = h % dim
            sign = 1.0 if ((h >> 16) & 1) == 0 else -1.0
            vecs[row_idx, bucket] += sign
        norm = float(np.linalg.norm(vecs[row_idx]))
        if norm > 0:
            vecs[row_idx] /= norm
    return vecs


def embed_texts(texts: Sequence[str], backend: str = "auto") -> Tuple[Any, str]:
    if not texts:
        return np.zeros((0, 0), dtype=np.float32), "empty"
    if backend in ("auto", "bge"):
        try:
            from sentence_transformers import SentenceTransformer  # type: ignore

            model = SentenceTransformer(MODEL_NAME)
            arr = model.encode(
                list(texts),
                normalize_embeddings=True,
                show_progress_bar=False,
            )
            return np.asarray(arr, dtype=np.float32), MODEL_NAME
        except Exception:
            if backend == "bge":
                raise
    return hash_embed_texts(texts, dim=128), "hash-fallback-128"


def compute_percentiles(embeddings: Any, sample_limit: int = 400) -> Dict[str, float]:
    n = int(embeddings.shape[0])
    if n < 2:
        return {"p60": 0.65, "p72": 0.72, "p85": 0.82, "p90": 0.88}
    rng = np.random.default_rng(42)
    if n > sample_limit:
        idx = rng.choice(n, size=sample_limit, replace=False)
        sub = embeddings[idx]
    else:
        sub = embeddings
    sim = sub @ sub.T
    tri = sim[np.triu_indices(sim.shape[0], k=1)]
    if tri.size == 0:
        return {"p60": 0.65, "p72": 0.72, "p85": 0.82, "p90": 0.88}
    return {
        "p60": float(np.percentile(tri, 60)),
        "p72": float(np.percentile(tri, 72)),
        "p85": float(np.percentile(tri, 85)),
        "p90": float(np.percentile(tri, 90)),
    }


def fit_pca(embeddings: Any, n_components: int = PCA_DIMS) -> Tuple[Any, Any]:
    n, d = embeddings.shape
    k = min(n_components, d, max(1, n - 1))
    mean = embeddings.mean(axis=0).astype(np.float32)
    centered = embeddings - mean
    if n < 2 or k == 0:
        basis = np.eye(n_components, d, dtype=np.float32)
        return mean, basis
    _, _, vt = np.linalg.svd(centered, full_matrices=False)
    basis = np.zeros((n_components, d), dtype=np.float32)
    basis[:k, :] = vt[:k, :]
    return mean, basis


def compute_centroids(
    candidates: Sequence[CandidateItem],
    embeddings: Any,
    id_to_row: Dict[str, int],
    positive_ids: set[str],
) -> Dict[str, Any]:
    """Maintain one L2-normalized centroid per cluster/genre of positive items."""
    by_cluster: Dict[str, List[Any]] = {}
    for item in candidates:
        if item.id not in positive_ids:
            continue
        row = id_to_row.get(item.id)
        if row is None:
            continue
        by_cluster.setdefault(item.genre_or_cluster, []).append(embeddings[row])

    centroids: Dict[str, Any] = {}
    for label, vecs in by_cluster.items():
        mat = np.vstack(vecs)
        c = mat.mean(axis=0)
        norm = float(np.linalg.norm(c))
        if norm > 0:
            centroids[label] = (c / norm).astype(np.float32)
    return centroids


def build_feature_vector(
    item: CandidateItem,
    vec: Any,
    pca_mean: Any,
    pca_basis: Any,
    centroids: Dict[str, Any],
    neg_vecs: List[Any],
    domain_counts: Dict[str, int],
    now_ms: float,
) -> Tuple[Any, float, float, float, str]:
    """
    Returns (feature_vec, best_pos_sim, second_pos_sim, max_neg_sim, best_cluster_label)
    """
    pca_feat = pca_basis @ (vec - pca_mean)
    is_tdd = 1.0 if item.source_type == "tdd-digest" else 0.0
    is_arch = 1.0 if item.source_type == "2iim-archive" else 0.0
    is_weekly = 1.0 if item.source_type == "2iim-weekly" else 0.0

    if item.word_count and item.word_count > 0:
        wc_norm = float(np.clip((item.word_count - 1200.0) / 2000.0, -1.0, 1.0))
    else:
        wc_norm = 0.0

    best_pos = 0.0
    second_pos = 0.0
    best_cluster = ""
    if centroids:
        scored = sorted(
            ((float(np.dot(vec, c)), label) for label, c in centroids.items()),
            key=lambda x: x[0],
            reverse=True,
        )
        best_pos, best_cluster = scored[0]
        if len(scored) > 1:
            second_pos = scored[1][0]

    max_neg = max((float(np.dot(vec, nv)) for nv in neg_vecs), default=0.0)
    fam = math.log1p(domain_counts.get(item.domain, 0)) / 3.0

    age_days = max(0.0, (now_ms - item.published_ts) / 86_400_000.0) if item.published_ts > 0 else 30.0
    freshness = math.exp(-age_days / 7.0) if item.source_type in ("tdd-digest", "2iim-weekly") else 0.0

    tail = np.array(
        [
            is_tdd,
            is_arch,
            is_weekly,
            wc_norm,
            best_pos,
            second_pos,
            max_neg,
            fam,
            freshness,
            1.0,  # bias term
        ],
        dtype=np.float32,
    )
    return np.concatenate([pca_feat.astype(np.float32), tail]), best_pos, second_pos, max_neg, best_cluster


def select_mmr_mix(
    scored_items: List[Dict[str, Any]],
    embeddings: Any,
    id_to_row: Dict[str, int],
    target_buckets: Dict[str, int],
    target_sources: Dict[str, int],
    target_size: int,
    exclude_ids: Optional[set[str]] = None,
) -> List[Dict[str, Any]]:
    excluded = exclude_ids or set()
    picked: List[Dict[str, Any]] = []
    picked_ids: set[str] = set(excluded)
    picked_vecs: List[Any] = []
    bucket_counts = {"core": 0, "adjacent": 0, "explore": 0}
    source_counts = {"2iim": 0, "tdd": 0}
    cluster_counts: Dict[str, int] = {}
    domain_counts: Dict[str, int] = {}

    pool = [entry for entry in scored_items if entry["item"].id not in excluded]

    for _ in range(target_size):
        best_entry: Optional[Dict[str, Any]] = None
        best_mmr = -1e9
        best_bucket: Optional[str] = None

        for entry in pool:
            item: CandidateItem = entry["item"]
            if item.id in picked_ids:
                continue
            bucket = entry["bucket"]
            if bucket_counts[bucket] >= target_buckets[bucket]:
                continue
            if source_counts[item.source_group] >= target_sources[item.source_group]:
                continue
            # All tdd.cat items share the generic "Tech Digest" label; use domain cap for them instead
            if (
                item.genre_or_cluster != "Tech Digest"
                and cluster_counts.get(item.genre_or_cluster, 0) >= MAX_PER_CLUSTER
            ):
                continue
            if domain_counts.get(item.domain, 0) >= MAX_PER_DOMAIN:
                continue

            row = id_to_row[item.id]
            vec = embeddings[row]
            redundancy = max((float(np.dot(vec, pv)) for pv in picked_vecs), default=0.0)
            mmr = MMR_ALPHA * entry["bucket_score"] - (1.0 - MMR_ALPHA) * redundancy
            if mmr > best_mmr:
                best_mmr = mmr
                best_entry = entry
                best_bucket = bucket

        if best_entry is None:
            break
        item = best_entry["item"]
        picked.append(best_entry)
        picked_ids.add(item.id)
        picked_vecs.append(embeddings[id_to_row[item.id]])
        bucket_counts[best_bucket] += 1  # type: ignore[index]
        source_counts[item.source_group] += 1
        if item.genre_or_cluster != "Tech Digest":
            cluster_counts[item.genre_or_cluster] = cluster_counts.get(item.genre_or_cluster, 0) + 1
        domain_counts[item.domain] = domain_counts.get(item.domain, 0) + 1

    # Pass 2: relax bucket quota but keep source quotas & domain cap
    if len(picked) < target_size:
        for entry in sorted(pool, key=lambda e: e["ucb_score"], reverse=True):
            if len(picked) >= target_size:
                break
            item = entry["item"]
            if item.id in picked_ids:
                continue
            if source_counts[item.source_group] >= target_sources[item.source_group]:
                continue
            if domain_counts.get(item.domain, 0) >= MAX_PER_DOMAIN:
                continue
            picked.append(entry)
            picked_ids.add(item.id)
            source_counts[item.source_group] += 1
            domain_counts[item.domain] = domain_counts.get(item.domain, 0) + 1

    # Pass 3: fill any remaining slots while still preferring under-filled source quotas
    if len(picked) < target_size:
        for entry in sorted(pool, key=lambda e: e["ucb_score"], reverse=True):
            if len(picked) >= target_size:
                break
            item = entry["item"]
            if item.id in picked_ids:
                continue
            if source_counts[item.source_group] >= target_sources[item.source_group]:
                continue
            picked.append(entry)
            picked_ids.add(item.id)
            source_counts[item.source_group] += 1

    return picked


def to_manifest_item(entry: Dict[str, Any]) -> Dict[str, Any]:
    item: CandidateItem = entry["item"]
    out: Dict[str, Any] = {
        "id": item.id,
        "sourceGroup": item.source_group,
        "sourceType": item.source_type,
        "bucket": entry["bucket"],
        "title": item.title,
        "url": item.url,
        "domain": item.domain,
        "genreOrCluster": item.genre_or_cluster,
        "needsFreedium": item.needs_freedium,
        "score": round(float(entry["ucb_score"]), 5),
        "reason": entry["reason"],
    }
    if item.blurb:
        out["blurb"] = item.blurb
    if item.word_count:
        out["wordCount"] = item.word_count
    if item.digest_date:
        out["digestDate"] = item.digest_date
    return out


def run_pipeline(
    sync_root: Path,
    mode: str = "retrain",
    backend: str = "auto",
    seed: int = 42,
) -> Dict[str, Any]:
    if np is None:
        raise RuntimeError("numpy is required to run scripts/recommendations.py")

    now_ms = time.time() * 1000.0
    ml_dir = sync_root / "ml"
    ml_dir.mkdir(parents=True, exist_ok=True)
    ensure_stignore_ml(sync_root)

    emb_path = ml_dir / "embeddings.npy"
    idx_path = ml_dir / "embedding_index.json"
    model_state_path = ml_dir / "rec_model_state.json"
    stats_path = ml_dir / "cluster_stats.json"
    manifest_path = sync_root / "recommendations.json"

    candidates = load_candidates(sync_root, now_ms=now_ms)
    items_by_id = {c.id: c for c in candidates}

    # Load or build embeddings
    id_to_row: Dict[str, int] = {}
    embeddings = None
    encoder_name = "cached"
    if mode != "rebuild" and emb_path.exists() and idx_path.exists():
        embeddings = np.load(emb_path)
        id_to_row = json.loads(idx_path.read_text(encoding="utf-8"))

    missing = [c for c in candidates if c.id not in id_to_row]
    if embeddings is None or mode == "rebuild":
        texts = [c.card_text for c in candidates]
        embeddings, encoder_name = embed_texts(texts, backend=backend)
        id_to_row = {c.id: i for i, c in enumerate(candidates)}
        atomic_save_npy(emb_path, embeddings)
        atomic_write_json(idx_path, id_to_row)
    elif mode == "ingest" and missing:
        new_vecs, encoder_name = embed_texts([c.card_text for c in missing], backend=backend)
        if new_vecs.shape[0] > 0:
            if embeddings.shape[0] == 0:
                embeddings = new_vecs
            elif embeddings.shape[1] == new_vecs.shape[1]:
                embeddings = np.vstack([embeddings, new_vecs])
            else:
                # Dimension mismatch (e.g. switched backend); rebuild all
                texts = [c.card_text for c in candidates]
                embeddings, encoder_name = embed_texts(texts, backend=backend)
                id_to_row = {}
            offset = len(id_to_row)
            for i, c in enumerate(missing if offset > 0 else candidates):
                id_to_row[c.id] = offset + i
            atomic_save_npy(emb_path, embeddings)
            atomic_write_json(idx_path, id_to_row)

    # Structural stats (percentiles + PCA basis)
    stats: Dict[str, Any] = {}
    if mode != "rebuild" and stats_path.exists():
        stats = json.loads(stats_path.read_text(encoding="utf-8"))
    if not stats or mode == "rebuild":
        pct = compute_percentiles(embeddings)
        pca_mean, pca_basis = fit_pca(embeddings, n_components=PCA_DIMS)
        stats = {
            "percentiles": pct,
            "encoder": encoder_name,
            "pcaMean": pca_mean.tolist(),
            "pcaBasis": pca_basis.tolist(),
            "updatedAt": now_ms,
        }
        atomic_write_json(stats_path, stats)
    else:
        pct = stats["percentiles"]
        pca_mean = np.asarray(stats["pcaMean"], dtype=np.float32)
        pca_basis = np.asarray(stats["pcaBasis"], dtype=np.float32)

    events = load_state_events(sync_root)
    sessions = load_session_durations(sync_root)
    signals, positive_ids, negative_ids, bucket_metrics, source_metrics = compute_reward_signals(
        events, sessions, items_by_id
    )

    centroids = compute_centroids(candidates, embeddings, id_to_row, positive_ids)
    neg_vecs = [embeddings[id_to_row[nid]] for nid in negative_ids if nid in id_to_row]
    domain_counts: Dict[str, int] = {}
    for pid in positive_ids:
        item = items_by_id.get(pid)
        if item:
            domain_counts[item.domain] = domain_counts.get(item.domain, 0) + 1

    # Feature dimension: PCA_DIMS + 10 context features
    feat_dim = PCA_DIMS + 10
    A = LINUCB_LAMBDA * np.eye(feat_dim, dtype=np.float32)
    b = np.zeros((feat_dim,), dtype=np.float32)
    cluster_beta: Dict[str, List[float]] = {}

    for item_id, reward, _ in signals:
        item = items_by_id.get(item_id)
        row = id_to_row.get(item_id)
        if item is None or row is None:
            continue
        x, _, _, _, _ = build_feature_vector(
            item, embeddings[row], pca_mean, pca_basis, centroids, neg_vecs, domain_counts, now_ms
        )
        A = FORGETTING_GAMMA * A + np.outer(x, x)
        b = FORGETTING_GAMMA * b + reward * x
        alpha_c, beta_c = cluster_beta.get(item.genre_or_cluster, [1.0, 1.0])
        if reward > 0:
            alpha_c += reward
        else:
            beta_c += abs(reward)
        cluster_beta[item.genre_or_cluster] = [alpha_c, beta_c]

    A_inv = np.linalg.inv(A)
    theta = A_inv @ b

    model_state = {
        "version": MANIFEST_VERSION,
        "updatedAt": now_ms,
        "feedbackEventCount": len(signals),
        "A": A.tolist(),
        "b": b.tolist(),
        "clusterBeta": cluster_beta,
    }
    atomic_write_json(model_state_path, model_state)

    # Score eligible (unseen, non-negative) candidates
    rng = np.random.default_rng(seed)
    mu_adj = pct["p72"]
    sigma_adj = 0.07
    tau_neg = pct["p90"]

    scored_entries: List[Dict[str, Any]] = []
    for item in candidates:
        if item.id in negative_ids or item.id in positive_ids:
            continue
        row = id_to_row.get(item.id)
        if row is None:
            continue
        x, best_pos, second_pos, max_neg, best_cluster = build_feature_vector(
            item, embeddings[row], pca_mean, pca_basis, centroids, neg_vecs, domain_counts, now_ms
        )
        mean_pred = float(np.dot(theta, x))
        bonus = LINUCB_ALPHA * math.sqrt(max(0.0, float(x @ A_inv @ x)))
        neg_penalty = max(0.0, max_neg - tau_neg) * NEG_PENALTY_GAMMA
        ucb_score = mean_pred + bonus - neg_penalty

        # Cluster Beta Thompson sample for explore bucket
        alpha_c, beta_c = cluster_beta.get(item.genre_or_cluster, [1.0, 1.0])
        thompson = float(rng.beta(max(0.5, alpha_c), max(0.5, beta_c)))

        # Assign bucket based on percentile bands (with cold-start diversity spread)
        goldilocks = math.exp(-0.5 * ((best_pos - mu_adj) / sigma_adj) ** 2)
        if not centroids:
            bucket_roll = int(hashlib.blake2b(item.id.encode("utf-8"), digest_size=2).hexdigest(), 16) % 10
            if bucket_roll < 4:
                bucket = "core"
                bucket_score = ucb_score + 0.3
                reason = f"Fresh pick from {item.domain}"
            elif bucket_roll < 7:
                bucket = "adjacent"
                bucket_score = ucb_score + 0.25
                reason = f"Worth exploring from {item.domain}"
            else:
                bucket = "explore"
                bucket_score = ucb_score + 0.45 * thompson
                reason = f"Something new from {item.domain}"
        elif best_pos >= pct["p85"]:
            bucket = "core"
            bucket_score = ucb_score + 0.5 * best_pos
            reason = f"Matches your interest in {best_cluster}"
        elif (pct["p60"] <= best_pos < pct["p85"]) and item.genre_or_cluster != best_cluster:
            bucket = "adjacent"
            bucket_score = ucb_score + 0.4 * goldilocks + 0.2 * second_pos
            reason = f"Bridges {best_cluster} & {item.genre_or_cluster}"
        else:
            bucket = "explore"
            bucket_score = ucb_score + 0.45 * thompson
            reason = f"Something new from {item.genre_or_cluster}"

        scored_entries.append(
            {
                "item": item,
                "bucket": bucket,
                "ucb_score": ucb_score,
                "bucket_score": bucket_score,
                "reason": reason,
            }
        )

    active_entries = select_mmr_mix(
        scored_entries,
        embeddings,
        id_to_row,
        BUCKET_TARGETS_ACTIVE,
        SOURCE_TARGETS_ACTIVE,
        ACTIVE_MIX_SIZE,
    )
    active_ids = {e["item"].id for e in active_entries}
    reserve_entries = select_mmr_mix(
        scored_entries,
        embeddings,
        id_to_row,
        BUCKET_TARGETS_RESERVE,
        SOURCE_TARGETS_RESERVE,
        RESERVE_POOL_SIZE,
        exclude_ids=active_ids,
    )

    manifest = {
        "version": MANIFEST_VERSION,
        "generatedAt": int(now_ms),
        "modelUpdatedAt": int(now_ms),
        "feedbackEventCount": len(signals),
        "bucketMetrics": bucket_metrics,
        "sourceMetrics": source_metrics,
        "activeMix": [to_manifest_item(e) for e in active_entries],
        "reservePool": [to_manifest_item(e) for e in reserve_entries],
    }
    atomic_write_json(manifest_path, manifest)
    return manifest


def main() -> int:
    parser = argparse.ArgumentParser(description="Personalized RSS/Blogs Recommendation Engine")
    parser.add_argument("--sync-root", required=True, help="Path to Syncthing RSS sync root")
    parser.add_argument(
        "--mode",
        choices=["retrain", "ingest", "rebuild"],
        default="retrain",
        help="Pipeline cadence mode",
    )
    parser.add_argument(
        "--backend",
        choices=["auto", "bge", "hash"],
        default="auto",
        help="Embedding backend (default: auto, uses BGE if installed else deterministic hash fallback)",
    )
    parser.add_argument("--seed", type=int, default=42, help="RNG seed for Thompson Sampling")
    args = parser.parse_args()

    manifest = run_pipeline(
        Path(args.sync_root).expanduser().resolve(),
        mode=args.mode,
        backend=args.backend,
        seed=args.seed,
    )
    print(
        f"Wrote recommendations.json: activeMix={len(manifest['activeMix'])}, "
        f"reservePool={len(manifest['reservePool'])}, signals={manifest['feedbackEventCount']}"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
