# Technical Specification: Personal RSS Reader & Sync Engine (v1)

**Scope:** Single-user, local-first RSS/Substack reader with cross-device state synchronization (Web & Android PWA) and server-side article clustering.

**Non-Goals:** Multi-tenancy, OAuth/user registration, native APK/Bubblewrap wrapping, Bionic reading, TTS/Podcast mode.

---

## 1. System Architecture & Tech Stack

The system uses a **hub-and-spoke, offline-first** architecture: a single Go binary with embedded SQLite acts as the source of truth, RSS poller, and clustering engine, while the React PWA uses IndexedDB (Dexie.js) as a local read/write cache.

```text
[RSS / Substack Feeds]
         │  (Background Poller: every 15–30 min, ETag/Last-Modified)
         ▼
┌──────────────────────────────────────────────────────────┐
│  Go 1.22+ Single Binary (net/http + chi)                 │
│  ├─ Feed Poller (gofeed + go-readability)                │
│  ├─ REST & Delta Sync API (Bearer Token Auth)            │
│  ├─ Clustering Worker (Embeddings + Agglomerative)       │
│  └─ Embedded SQLite (modernc.org/sqlite, WAL Mode)       │
└──────────────────────────────────────────────────────────┘
         ▲  HTTPS (JSON Delta Sync + Article Fetch)
         │
    ┌────┴──────────────────────┐
    ▼                           ▼
[Desktop Web Browser]     [Android Chrome PWA]
  React 18 + Vite           React 18 + Vite
  Dexie.js (IndexedDB)      Dexie.js (IndexedDB)
  Service Worker (Cache)    Service Worker (Cache)

```

| Layer | Technology | Rationale |
| --- | --- | --- |
| **Backend** | Go 1.22+, `net/http`, `gofeed`, `go-shiori/go-readability` | Single static binary, ~15–25 MB RAM footprint, native concurrency for feed polling. |
| **Database** | SQLite 3 (`modernc.org/sqlite`, pure Go, no CGO) | Zero operational overhead; WAL mode handles concurrent reads and writes cleanly. |
| **Frontend** | React 18, TypeScript, Vite, Tailwind CSS, `DOMPurify` | Fast SPA shell; `DOMPurify` prevents XSS from untrusted RSS HTML. |
| **Client Cache** | IndexedDB via `Dexie.js` + `dexie-react-hooks` | Instant offline reading and reactive UI updates via `useLiveQuery`. |
| **Android** | `vite-plugin-pwa` (Web App Manifest + Workbox) | Native "Add to Home Screen" standalone app on Android Chrome without APK maintenance. |
| **Hosting** | Single $4–$5/mo VPS (e.g., EC2 `t4g.nano` / Fly.io) + Caddy | Automatic TLS via Caddy; SQLite backed up daily via Litestream or cron `sqlite3 .backup`. |

---

## 2. Data Model

### 2.1 Server Schema (SQLite — WAL Mode)

Initialize SQLite on startup with:

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

```

```sql
CREATE TABLE feeds (
    id              TEXT PRIMARY KEY,          -- SHA-256(normalized_url)[:16]
    url             TEXT NOT NULL UNIQUE,
    title           TEXT NOT NULL,
    site_url        TEXT,
    etag            TEXT,                      -- HTTP Conditional GET
    last_modified   TEXT,                      -- HTTP Conditional GET
    last_polled_at  INTEGER NOT NULL DEFAULT 0,-- Epoch ms
    created_at      INTEGER NOT NULL
);

CREATE TABLE articles (
    id              TEXT PRIMARY KEY,          -- SHA-256(feed_id + ":" + guid_or_url)[:16]
    feed_id         TEXT NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
    guid            TEXT NOT NULL,
    url             TEXT NOT NULL,
    title           TEXT NOT NULL,
    author          TEXT,
    summary         TEXT,                      -- Plaintext snippet (first ~500 chars)
    content_html    TEXT NOT NULL,             -- Full sanitized or extracted HTML
    published_at    INTEGER NOT NULL,          -- Epoch ms
    fetched_at      INTEGER NOT NULL,
    embedding       BLOB,                      -- Raw float32 little-endian bytes (384 or 768 dims)
    cluster_id      TEXT REFERENCES clusters(id) ON DELETE SET NULL,
    UNIQUE(feed_id, guid)
);

CREATE INDEX idx_articles_published ON articles(published_at DESC);
CREATE INDEX idx_articles_feed ON articles(feed_id, published_at DESC);
CREATE INDEX idx_articles_cluster ON articles(cluster_id);

CREATE TABLE article_states (
    article_id       TEXT PRIMARY KEY REFERENCES articles(id) ON DELETE CASCADE,
    feed_id          TEXT NOT NULL,
    read_percentage  INTEGER NOT NULL DEFAULT 0 CHECK (read_percentage BETWEEN 0 AND 100),
    is_saved         INTEGER NOT NULL DEFAULT 0, -- 0 or 1
    is_archived      INTEGER NOT NULL DEFAULT 0, -- 0 or 1
    is_not_interested INTEGER NOT NULL DEFAULT 0,-- 0 or 1
    updated_at       INTEGER NOT NULL            -- Epoch ms (client/server LWW clock)
);

CREATE INDEX idx_states_updated ON article_states(updated_at);

CREATE TABLE clusters (
    id              TEXT PRIMARY KEY,
    label           TEXT NOT NULL,             -- Medoid title or top TF-IDF bigrams
    article_count   INTEGER NOT NULL DEFAULT 0,
    updated_at      INTEGER NOT NULL
);

```

### 2.2 Client Schema (Dexie.js / IndexedDB)

```typescript
// src/db/schema.ts
import Dexie, { Table } from 'dexie';

export interface Feed {
  id: string;
  url: string;
  title: string;
  siteUrl?: string;
  lastPolledAt: number;
}

export interface Article {
  id: string;
  feedId: string;
  url: string;
  title: string;
  author?: string;
  summary: string;
  contentHtml: string;
  publishedAt: number;
  clusterId?: string | null;
}

export interface ArticleState {
  articleId: string;
  feedId: string;
  readPercentage: number;     // 0–100
  isSaved: boolean;
  isArchived: boolean;
  isNotInterested: boolean;
  updatedAt: number;          // Epoch ms
  syncPending: 0 | 1;         // 1 = dirty local write waiting for POST /api/sync
}

export interface Cluster {
  id: string;
  label: string;
  articleCount: number;
  updatedAt: number;
}

export interface SyncMeta {
  key: 'sync_cursor';
  lastSyncAt: number;         // Server timestamp returned from last successful sync
}

export class RssDatabase extends Dexie {
  feeds!: Table<Feed, string>;
  articles!: Table<Article, string>;
  articleStates!: Table<ArticleState, string>;
  clusters!: Table<Cluster, string>;
  syncMeta!: Table<SyncMeta, string>;

  constructor() {
    super('PersonalRssDb');
    this.version(1).stores({
      feeds: 'id, url, lastPolledAt',
      articles: 'id, feedId, publishedAt, clusterId',
      articleStates: 'articleId, feedId, isSaved, isArchived, isNotInterested, syncPending',
      clusters: 'id, updatedAt',
      syncMeta: 'key',
    });
  }
}

export const db = new RssDatabase();

```

---

## 3. REST API Contract

All `/api/*` endpoints require `Authorization: Bearer <RSS_API_TOKEN>` (validated via `subtle.ConstantTimeCompare`) and restrict CORS to `PWA_ORIGIN`.

### 3.1 Feeds Management

* **`GET /api/feeds`** — Returns all subscribed feeds.
* **`POST /api/feeds`** — Subscribe to a new feed.
* Body: `{ "url": "[https://newsletter.substack.com/feed](https://newsletter.substack.com/feed)" }`
* Behavior: Validates `http`/`https` scheme, blocks private/loopback IPs (SSRF protection), fetches and parses immediately, inserts feed + initial articles, triggers async embedding/clustering, returns `201 Created`.


* **`DELETE /api/feeds/{id}`** — Unsubscribes and cascades deletion of articles/states.
* **`POST /api/feeds/refresh`** — Forces an immediate background poll of all feeds (`202 Accepted`).

### 3.2 Articles & Clusters

* **`GET /api/articles?since=<epoch_ms>&limit=100`** — Returns articles fetched after `since` (used for incremental hydration into Dexie).
* **`GET /api/clusters`** — Returns active clusters with their `id`, `label`, `articleCount`, and member `articleIds`.

### 3.3 Metadata Sync (`POST /api/sync`)

Single round-trip delta sync for reading metadata.

**Request:**

```json
{
  "lastSyncAt": 1764320000000,
  "dirtyStates": [
    {
      "articleId": "a1b2c3d4e5f60718",
      "feedId": "9f8e7d6c5b4a3210",
      "readPercentage": 64,
      "isSaved": true,
      "isArchived": false,
      "isNotInterested": false,
      "updatedAt": 1764320145120
    }
  ]
}

```

**Response (`200 OK`):**

```json
{
  "serverTime": 1764320150000,
  "updatedStates": [
    {
      "articleId": "ff00112233445566",
      "feedId": "9f8e7d6c5b4a3210",
      "readPercentage": 100,
      "isSaved": false,
      "isArchived": true,
      "isNotInterested": false,
      "updatedAt": 1764320110000
    }
  ]
}

```

**Server Conflict Resolution (SQLite Upsert):**
Wrap the batch in a single SQLite transaction. For `read_percentage`, always keep the monotonic maximum so glancing at an article on another device never resets progress; for boolean flags, use Last-Write-Wins (`updated_at`):

```sql
INSERT INTO article_states (
    article_id, feed_id, read_percentage, is_saved, is_archived, is_not_interested, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(article_id) DO UPDATE SET
    read_percentage   = MAX(article_states.read_percentage, excluded.read_percentage),
    is_saved          = CASE WHEN excluded.updated_at >= article_states.updated_at THEN excluded.is_saved ELSE article_states.is_saved END,
    is_archived       = CASE WHEN excluded.updated_at >= article_states.updated_at THEN excluded.is_archived ELSE article_states.is_archived END,
    is_not_interested = CASE WHEN excluded.updated_at >= article_states.updated_at THEN excluded.is_not_interested ELSE article_states.is_not_interested END,
    updated_at        = MAX(article_states.updated_at, excluded.updated_at);

```

Then return `SELECT * FROM article_states WHERE updated_at > ?` (using `req.LastSyncAt`).

---

## 4. Backend Implementation Details (Go)

### 4.1 Background RSS Poller

* Runs on a `time.NewTicker(20 * time.Minute)` with a bounded worker pool (e.g., `sem := make(chan struct{}, 5)` goroutines) so slow feeds don't block the loop.
* Uses `http.Client{Timeout: 10 * time.Second}` with a custom `DialContext` that rejects RFC 1918, loopback, and link-local IP ranges (prevents SSRF).
* Sends `If-None-Match` (`etag`) and `If-Modified-Since` (`last_modified`) headers. If the feed returns `304 Not Modified`, skip XML parsing entirely.
* **Full-Text Extraction:** Many RSS feeds only ship a 2-sentence excerpt. If `len(stripHTML(item.Content)) < 400`, fetch `item.Link` and extract the clean article body using `go-shiori/go-readability`. Fall back to `item.Description` if extraction fails.
* **Retention Pruning:** Nightly job deletes articles older than 90 days where `is_saved = 0` to keep SQLite and IndexedDB lean.

### 4.2 Clustering Pipeline (Priority 4)

Runs asynchronously on the server whenever the poller inserts new articles.

1. **Input Text Construction:** Concatenate `title + "\n" + first_500_chars(plaintext_body)`. Ignore full body text to prevent length dilution.
2. **Embedding Generation:**
* **Recommended (Zero Server RAM):** Call Gemini `text-embedding-004` (768 dims) or OpenAI `text-embedding-3-small` (reduced to 512 dims) in batches for newly ingested articles. Cost for 1 user (~50–100 articles/day) is negligible (< $0.01/month).
* **Offline Alternative:** Run `all-MiniLM-L6-v2` (384 dims) via `onnxruntime_go` if you want zero external API calls.
* Normalize every vector to unit $L_2$ length before storing as a raw little-endian `float32` `BLOB` in `articles.embedding`.


3. **Clustering Algorithm (Agglomerative Hierarchical — Average Linkage):**
* Load vectors for all **unread, non-archived, non-"not interested"** articles from the last 14 days (typically $N = 50\text{–}300$; memory $< 1\text{ MB}$).
* Compute pairwise cosine distance $d(u, v) = 1 - (u \cdot v)$ (dot product suffices since vectors are unit-normalized).
* Iteratively merge the two closest clusters using **UPGMA (Average Linkage)** until the minimum inter-cluster distance exceeds threshold $\tau = 0.35$ (equivalent to cosine similarity $< 0.65$; tune between `0.30` and `0.42` based on your feeds).
* Only persist clusters with `article_count >= 2`; singletons keep `cluster_id = NULL`.


4. **Cluster Labeling:**
* Pick the **medoid** article (the article with the highest average cosine similarity to all other articles in the cluster) and use its title (or top 2–3 TF-IDF bigrams across the cluster's titles) as `clusters.label`.


5. **Persistence:** Write updated `clusters` and `articles.cluster_id` in a single SQLite transaction.

---

## 5. Frontend & PWA Implementation Details (React + TypeScript)

### 5.1 Core Views & Filtering

1. **Inbox (Default):** Unread/in-progress articles where `isArchived === false && isNotInterested === false`, sorted by `publishedAt DESC`. Includes a toggle for **Clustered View** (groups articles by `clusterId`, collapsing related news/essays into expandable cards) vs. **Chronological View**.
2. **Saved:** `isSaved === true` (regardless of read percentage).
3. **Archived:** `isArchived === true`.
4. **Feeds Manager:** Add/remove RSS URLs, view last polled timestamp, trigger manual refresh.
5. **Reader View:** Clean typography (`max-w-[65ch]`, dark/light theme), sanitized HTML via `DOMPurify.sanitize(article.contentHtml)`, sticky top progress bar, and floating bottom action bar (`Save`, `Archive`, `Not Interested`, `Open Original`).

### 5.2 Read Tracking (`useReadTracker`)

* Uses a `1000ms` throttled `scroll` listener with `{ passive: true }` and `document.visibilitychange` flush.
* Tracks `maxPctRef` in a `useRef` (never `useState`) to prevent React re-render thrashing.
* Writes directly to Dexie via `db.articleStates.update()` (falling back to `put()` on first interaction) so concurrent clicks on `Save` or `Archive` are never clobbered.
* Auto-marks an article as read when `readPercentage >= 90` (optional visual badge; does not auto-archive unless configured).

### 5.3 Offline-First Sync Engine (`src/sync/syncEngine.ts`)

* **Sync Triggers:**
1. App startup.
2. Window focus / `visibilitychange` returning to `visible`.
3. Browser `online` event after being offline.
4. Debounced 5 seconds after an explicit user action (`Save`, `Archive`, `Not Interested`).
5. Periodic 60-second interval while tab is visible.


* **Execution Flow:**
1. Acquire an in-memory mutex (`isSyncing`) to prevent overlapping requests.
2. Query `db.articleStates.where('syncPending').equals(1).toArray()`.
3. Read `lastSyncAt` from `db.syncMeta`.
4. `POST /api/sync` with `{ lastSyncAt, dirtyStates }`.
5. Inside a `db.transaction('rw', db.articleStates, db.syncMeta, ...)`:
* Clear `syncPending = 0` on synced rows **only if** their local `updatedAt` has not advanced during the network call.
* Bulk-merge `updatedStates` from the server using the same `MAX(readPercentage)` + LWW rule.
* Update `lastSyncAt = response.serverTime`.


6. Call `GET /api/articles?since=<lastArticleFetchedAt>` and `GET /api/clusters`, bulk-putting new articles and clusters into Dexie.



### 5.4 PWA Configuration (`vite-plugin-pwa`)

* `registerType: 'autoUpdate'`
* Manifest: `display: 'standalone'`, `theme_color`, `background_color`, 192px and 512px PNG icons.
* Workbox strategy:
* **App Shell (JS/CSS/HTML):** Precache (`CacheFirst`).
* **API calls (`/api/*`):** `NetworkOnly` (Dexie handles all offline data persistence; caching API JSON in Workbox creates stale-state bugs).
* **External Article Images:** `CacheFirst` with `ExpirationPlugin` (`maxEntries: 200`, `maxAgeSeconds: 7 * 86400`) so saved articles render images offline on Android.



---

## 6. Repository Structure

```text
rss-reader/
├── server/
│   ├── cmd/server/main.go          # HTTP server, graceful shutdown, ticker startup
│   ├── internal/
│   │   ├── api/                    # Auth middleware, handlers (feeds, articles, sync, clusters)
│   │   ├── db/                     # SQLite init, migrations, prepared queries
│   │   ├── poller/                 # gofeed, SSRF-safe client, go-readability
│   │   └── cluster/                # Embedding client, Agglomerative clustering, labeling
│   ├── go.mod
│   └── Dockerfile
├── web/
│   ├── src/
│   │   ├── api/client.ts           # Typed fetch wrapper with Bearer token
│   │   ├── db/schema.ts            # Dexie.js database definition
│   │   ├── sync/syncEngine.ts      # Delta sync loop & mutex
│   │   ├── hooks/
│   │   │   ├── useReadTracker.ts   # Throttled passive scroll tracker
│   │   │   └── useArticleActions.ts# Save, Archive, Not Interested mutations
│   │   ├── components/             # ArticleList, ClusterCard, ReaderView, FeedManager
│   │   └── App.tsx
│   ├── vite.config.ts              # vite-plugin-pwa setup
│   └── package.json
└── Caddyfile                       # Reverse proxy + automatic HTTPS

```

---

## 7. Implementation Milestones

1. **Milestone 1 — Backend Core & Feed Ingestion:**
* Initialize Go module, SQLite WAL migrations, Bearer auth middleware.
* Implement `POST/GET/DELETE /api/feeds`, SSRF-safe poller with `gofeed` + `go-readability`, and `GET /api/articles`.


2. **Milestone 2 — React PWA & Local State Tracking:**
* Scaffold Vite + React + TypeScript + `vite-plugin-pwa` + Dexie.js.
* Build Feed Manager, Inbox list, sanitized Reader View, `useReadTracker`, and `Save` / `Archive` / `Not Interested` actions.


3. **Milestone 3 — Cross-Device Sync:**
* Implement `POST /api/sync` in Go with SQLite LWW + monotonic `read_percentage` upsert.
* Wire `syncEngine.ts` in React and verify offline-to-online convergence across desktop Chrome and installed Android Chrome PWA.


4. **Milestone 4 — Server-Side Clustering:**
* Add embedding generation on article ingest and store `float32` BLOBs in SQLite.
* Implement UPGMA Agglomerative Clustering + medoid labeling in Go, expose `GET /api/clusters`, and add the Clustered View toggle in the Inbox UI.

---

## 8. Sample RSS Feed URLs for development and testing
https://arpitbhayani.me/rss.xml
https://tdd.cat/rss.xml