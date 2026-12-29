# Personalized Recommendation Engine Implementation Plan
*(2IIM Blogs + `tdd.cat` Digest — Spotify Mix / Discovery Style)*

## 1. Goals & Architecture Overview

Build a local-first, continuously learning recommendation engine on top of the existing macOS `bge-base-en-v1.5` embedding stack, UPGMA clusters, and CRDT NDJSON state logs. No new ML models or remote servers are required.

* **Dual-Source Blending:** Combine **2IIM Blogs** (evergreen humanities/science/economics/culture archive + weekly roundups) and **`tdd.cat` Digest** (rolling 7-day tech news, systems, and research links) with balanced source quotas (default 50/50) so the larger 2IIM archive never drowns out `tdd.cat`.
* **Spotify Mix–Style Diversity:** Assemble every Daily Mix across three explicit intent buckets—**Already Like (`core`)**, **Might Like (`adjacent`)**, and **Haven't Tried Before (`explore`)**—with Maximal Marginal Relevance (MMR) anti-repetition caps.
* **Continuous On-Device Retraining:** Keep `bge-base-en-v1.5` frozen and continuously update two lightweight statistical layers (**`LinUCB` contextual bandit** + **cluster-level Beta Thompson Sampling**) directly from append-only `state/<device>.ndjson` logs in milliseconds on macOS.
* **Instant Offline-Capable UI:** Sync a tiny `recommendations.json` manifest (~20–40 KB) containing both `activeMix` (12 items) and a `reservePool` (30–40 backup items) so Android stays responsive and self-refilling even when the MacBook is asleep.

---

## 2. Storage Layout & Sync Strategy

Keep heavy embedding matrices and bandit model weights Mac-local via `.stignore`, and sync only the compact `recommendations.json` artifact via Syncthing.

```text
<syncRoot>/
├── ml/                           # Add "ml/" to .stignore (macOS only)
│   ├── embeddings.npy            # Float32 normalized card embeddings keyed by id
│   ├── embedding_index.json      # Mapping: article id -> row index in embeddings.npy
│   ├── rec_model_state.json      # LinUCB matrices (A, b), PCA basis, Beta priors
│   └── cluster_stats.json        # Percentile thresholds, UPGMA centroids, c-TF-IDF labels
├── recommendations.json          # Synced to Android (~20–40 KB): activeMix + reservePool
├── blogs/                        # Existing 2IIM archive & weekly lists (read-only)
├── digests/                      # Existing tdd.cat 7-day files (read-only)
└── state/
    └── <device>.ndjson           # Existing CRDT log (source of truth for retraining)
```

* **Atomic writes:** Both the Python trainer and the app write to `.tmp` and rename atomically so Syncthing never syncs half-written files.
* **Pruning resilience:** Embed display metadata (`title`, `url`, `domain`, `blurb`, `digestDate`) directly inside `recommendations.json` so `tdd.cat` cards remain renderable even after `digests/` prunes files older than 14 days.

---

## 3. Data Contracts

### 3.1 Synced Manifest (`src/types/recommendations.ts`)

```ts
export type RecSourceGroup = '2iim' | 'tdd';
export type RecSourceType = '2iim-archive' | '2iim-weekly' | 'tdd-digest';
export type RecBucket = 'core' | 'adjacent' | 'explore';

export interface RecommendationItem {
  id: string;                 // SHA-256(canonicalUrl).slice(0, 16)
  sourceGroup: RecSourceGroup;
  sourceType: RecSourceType;
  bucket: RecBucket;
  title: string;
  url: string;
  domain: string;
  blurb?: string;             // summary (2IIM) or blurb (tdd.cat)
  genreOrCluster: string;     // 2IIM genre or c-TF-IDF cluster label
  wordCount?: number;         // present for 2IIM archive; omitted for lazy tdd.cat
  digestDate?: string;        // "YYYY-MM-DD" for tdd.cat items
  needsFreedium?: boolean;    // reuses FREEDIUM_DOMAINS flag for 2IIM links
  score: number;              // calibrated score for reserve refill ordering
  reason: string;             // e.g. "Bridges Distributed Systems & Economics"
}

export interface RecommendationsManifest {
  version: number;
  generatedAt: number;
  modelUpdatedAt: number;
  feedbackEventCount: number;
  bucketMetrics: Record<RecBucket, { shown: number; engaged: number }>;
  sourceMetrics: Record<RecSourceGroup, { shown: number; engaged: number }>;
  activeMix: RecommendationItem[];   // 12 curated items (6 2IIM, 6 tdd.cat)
  reservePool: RecommendationItem[]; // 30–40 backup items for instant Android refill
}
```

### 3.2 `StateEvent` Extensions (`<syncRoot>/state/<device>.ndjson`)

Reuse existing `isSaved`, `digestHidden`, and `notInterested` fields, and add minimal impression/feedback tracking:

```ts
eventType?: 'state' | 'rec_impression' | 'rec_open' | 'rec_feedback';
recBucket?: RecBucket;
recSourceGroup?: RecSourceGroup;
recFeedback?: 'more' | 'less';
```

---

## 4. Dual-Source Embedding & Scoring Pipeline (macOS)

### 4.1 Uniform Card Embeddings
Avoid mixing full-text 2IIM HTML with short `tdd.cat` headlines, which skews vector geometry. Embed a single uniform card string for both sources using frozen `BAAI/bge-base-en-v1.5` (no instruction prefix required in v1.5):

```text
"{title}. Source: {domain}. {genre_prefix}{summary_or_blurb}"
```

### 4.2 Percentile Calibration (Critical for `bge-base-en-v1.5`)
Because contrastive training compresses `bge-base-en-v1.5` cosine similarities roughly into `[0.60, 1.0]`, never hardcode raw similarity thresholds. Compute library-wide pairwise cosine percentiles on every structural rebuild:
* **Strong positive band:** `>= p85`
* **Adjacent discovery Goldilocks band:** `p60` to `p85` ($\mu \approx p72$, $\sigma \approx 0.07$)
* **Negative repulsion threshold ($\tau_{\text{neg}}$):** `p90`

### 4.3 Multi-Interest User Profile & Negative Isolation
* **Positive centroids:** Maintain one L2-normalized weighted centroid $c_k$ per active UPGMA cluster $k$ (never collapse unrelated interests into a single average vector).
* **Negative repulsion set ($N$):** Keep individual `notInterested` / `digestHidden` embeddings un-averaged; compute hinge repulsion using the **maximum** cosine match:
  $$s_{\text{neg}}(a) = \max_{n \in N} \cos(v_a, v_n), \quad P_{\text{neg}}(a) = \max(0,\; s_{\text{neg}}(a) - \tau_{\text{neg}}) \cdot \gamma$$

### 4.4 3-Bucket Mix Assembly & MMR Anti-Repetition
Construct a 12-item `activeMix` (6 from `2iim`, 6 from `tdd`) plus a 30–40 item `reservePool`:

| Bucket | Share | Selection Rule | Purpose |
| :--- | :---: | :--- | :--- |
| **`core` (Already Like)** | 40% | Top `LinUCB` score + highest cosine match to active/saved cluster centroids | Anchors the mix in proven current interests |
| **`adjacent` (Might Like)** | 35% | Gaussian Goldilocks band centered at library $\mu$ from a **different** UPGMA cluster/domain than top-read clusters + bonus for second-closest centroid ($s_{\text{bridge}}$) | Surfaces cross-disciplinary fresh domains without feeling random |
| **`explore` (Try New)** | 25% | Cluster-level Beta Thompson Sampling $\tilde{p}_c \sim \text{Beta}(\alpha_c, \beta_c)$ over low-exposure genres/clusters/domains (passing $s_{\text{neg}} < \tau_{\text{neg}}$) | Prevents permanent blind spots and echo chambers |

Apply **Maximal Marginal Relevance (MMR)** as slots are filled sequentially:
$$\text{MMR}(a) = \alpha \cdot \text{Score}(a) - (1 - \alpha) \cdot \max_{j \in S} \cos(v_a, v_j)$$
with hard diversity caps: **max 2 articles per UPGMA cluster** and **max 2 per `domain`** per mix.

---

## 5. Continuous Retraining Loop (macOS `launchd`)

### 5.1 Compact Feature Vector ($x_a$, $d \approx 24$)
To avoid overfitting on single-user label volume (~3–15 events/day), compress each candidate into:
1. `10–12` PCA components of the frozen `bge-base-en-v1.5` card embedding.
2. Source/type flags: `is_tdd`, `is_2iim_archive`, `is_2iim_weekly`.
3. Normalized `wordCount` bucket (quick read vs. long essay; neutral `0.0` for lazy `tdd.cat` items).
4. Cosine similarity to nearest positive centroid, second-nearest positive centroid, and max similarity to negative set $N$.
5. Log domain familiarity count + exponential freshness boost for `tdd.cat` and `2IIM Weekly`.

### 5.2 Online Contextual Bandit (`LinUCB`)
Maintain ridge-regression matrix $A \in \mathbb{R}^{d \times d}$ (initialized to $\lambda I$) and vector $b \in \mathbb{R}^{d}$. Update on every new labeled event with gentle recency forgetting ($\gamma \approx 0.995$):
$$A \leftarrow \gamma A + x_t x_t^\top, \qquad b \leftarrow \gamma b + r_t x_t, \qquad \theta = A^{-1} b$$
Score candidates deterministically with exploration bonus:
$$\text{Score}_{\text{UCB}}(a) = \theta^\top x_a + \alpha \sqrt{x_a^\top A^{-1} x_a}$$

### 5.3 Reward Function ($r_t \in [-1, +1]$)

| Event / Signal (`state/<device>.ndjson`) | Reward $r_t$ | Notes |
| :--- | :---: | :--- |
| Deep read / finished (active time $\ge 40\%$ of `wordCount / 220 WPM` or scroll $\ge 75\%$) | `+1.0` | Strongest true satisfaction signal |
| Explicit `recFeedback: 'more'` | `+0.9` | Clean fast feedback |
| Saved (`isSaved: true`) | `+0.8` | Upgrades to `+1.0` once deeply read |
| Partial read (>30s active, scroll 25–75%) | `+0.4` | Moderate curiosity |
| Quick bounce / archive without reading (<15s active) | `-0.1` | Avoids punishing inbox-zero triage |
| Ignored impression (shown 3+ separate days, never tapped) | `-0.15` | Prevents stale cards camping at the top |
| Explicit `notInterested` / `digestHidden` / `recFeedback: 'less'` | `-1.0` | Strong negative + added to repulsion set $N$ |

### 5.4 3-Cadence `launchd` Schedule (`Nice: 10`, `ProcessType: Background`)
1. **Event-Driven Fast Retrain (<100 ms):** Triggered when `<syncRoot>/state/` changes via Syncthing. Parses new NDJSON events, updates $A, b$ and Beta priors, re-scores cached vectors, and atomically writes `recommendations.json`.
2. **Daily Ingestion & Embedding Pass:** Embeds *only* newly added items in `digests/tdd_*.json` and `blogs/weekly/*.json`, appends to `embeddings.npy`, excludes `tdd.cat` items older than 14 days, and refreshes `recommendations.json`.
3. **Weekly / Monthly Structural Rebuild:** After ~150–200+ new items arrive, re-fits PCA basis, UPGMA clusters, c-TF-IDF labels, and similarity percentiles, then **deterministically replays** the entire `state/*.ndjson` log into a fresh `rec_model_state.json`.

---

## 6. UI & Store Integration

### 6.1 Platform Adapter (`src/platform/adapter.ts`)
Add one lightweight helper to `TauriPlatformAdapter` and `CapacitorPlatformAdapter`:
* `readRecommendations(): Promise<RecommendationsManifest | null>` — reads and parses `<syncRoot>/recommendations.json` (returns `null` if missing).

### 6.2 Store (`src/store/useRssStore.ts`)
* **State:** `recommendations: RecommendationsManifest | null`, `discoverSourceFilter: 'both' | '2iim' | 'tdd'`, `discoverBalance: number` (familiar vs. exploratory slider).
* **Actions:**
  * `loadRecommendations()` — loads `recommendations.json` on startup and Syncthing refresh.
  * `visibleMix` selector — filters `activeMix` against local `itemStates[id]` and promotes eligible items from `reservePool` immediately when an item is saved, read, or marked `notInterested`.
  * `shuffleDiscoverMix()` — draws a fresh 12-item set from `reservePool` client-side without waiting for macOS.
  * `logRecEvent(eventType, item, recFeedback?)` — appends `rec_impression`, `rec_open`, or `rec_feedback` to `state/<device>.ndjson`.

### 6.3 New Tab: `src/components/DiscoverTab.tsx`
* **Header:** Segmented source toggle (`Both` | `2IIM` | `TDD.cat`), optional *Familiar ↔ Exploratory* balance slider, and a **Shuffle Mix** button.
* **Card Layout:**
  * Top badges: Source (`TDD.cat` vs. `2IIM · Genre` / `2IIM Weekly`) + Bucket pill (`For You` / `Adjacent` / `Try New`).
  * Body: Title, domain, est. read time (or `"Live fetch"` tag for un-fetched `tdd.cat` links), and the explainable `reason` line.
  * Actions: Tap card to **Read**; trailing compact buttons for **Save**, **Not Interested** (immediate hide + Undo toast), and overflow **More / Less like this**.
* **Impression Logging:** Single `IntersectionObserver` firing once when a card stays $\ge 50\%$ visible for 1.5s (deduplicated once per calendar day per device).

### 6.4 Hooks in Existing Views
* **`DigestTab.tsx`:** Keep sticky chronological headers unchanged; add a subtle `"Top Pick"` badge on items present in `recommendations.json` and an optional `By Date` | `Recommended` sort toggle.
* **`BlogsTab.tsx`:** Add **`Recommended`** to the Archive sort selector alongside `Shuffle / Random Pick`, `Shortest First`, `Longest First`, and `Newest Year`.
* **`ReaderView.tsx`:** Reuse `activeBlogContent` (cached 2IIM HTML) and `ephemeralArticle` (`tdd.cat` / un-cached weekly links). Emit `rec_open` on open and show a compact end-of-article prompt (`"Enjoyed this pick? More like this / Less like this"`).
* **Dashboard:** Add a **Discovery Health** card displaying `bucketMetrics` (*For You vs. Adjacent vs. Try New* read rate), `sourceMetrics` (*2IIM vs. tdd.cat* share), and `modelUpdatedAt`.

---

## 7. Phased Rollout Order

1. **Phase 1 — Cold-Start Baseline (macOS Python script):** Implement uniform `bge-base-en-v1.5` card embedder over `blogs/index.json` and `digests/tdd_*.json`, percentile calibration, 3-bucket + MMR selection, and atomic `recommendations.json` export.
2. **Phase 2 — Online Retraining Layer:** Add PCA feature compression, `LinUCB` matrix updates, cluster Beta Thompson Sampling, NDJSON reward parsing, deterministic full-log replay, and `launchd` plists.
3. **Phase 3 — App Store & `DiscoverTab.tsx`:** Add `readRecommendations()` to platform adapters, extend `StateEvent`, wire `useRssStore.ts` local filtering + `reservePool` refill, and build `DiscoverTab.tsx` with `IntersectionObserver` impression logging.
4. **Phase 4 — Cross-View Polish & Monitoring:** Add `Recommended` sort to `BlogsTab.tsx`, pick badges to `DigestTab.tsx`, end-of-article feedback to `ReaderView.tsx`, and the **Discovery Health** card on the Dashboard.