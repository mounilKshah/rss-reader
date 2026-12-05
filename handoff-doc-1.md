# Technical Handoff Document: Edge-Native RSS PWA

**Author:** Staff Software Engineer / Lead ML Architect
**Target Audience:** Frontend/Full-Stack Developers implementing the v1 system.
**Scope:** A local-first, AI-enhanced RSS Progressive Web App (PWA) optimized for a micro-scale user base (1-2 users).

---

## 1. Architectural Vision

To avoid the overhead of maintaining a heavy database and monolithic backend for a 1-2 user system, this architecture embraces a **Local-First, Edge-Compute** model. The browser acts as the primary compute environment, utilizing Web Workers for mathematical operations ($O(N^2)$ clustering), WebGPU for local ML inference, and IndexedDB for persistence.

The backend is relegated to a hyper-efficient, stateless **Golang microservice** that acts strictly as a high-speed CORS proxy and XML-to-JSON normalization layer, scaling down to zero cost.

### 1.1 Technology Stack

* **Frontend Framework:** React 18+ (Strict Mode, Vite for bundling, React Context or Zustand for lightweight global state).
* **Local Database:** IndexedDB via **Dexie.js** (integrated with `dexie-react-hooks` for reactive UI updates).
* **Backend Proxy:** Golang 1.22+ (using standard `net/http` or a lightweight router like `chi` deployed as a serverless function on AWS Lambda, Cloudflare, or Vercel).
* **Edge AI Engine:** `transformers.js` running in dedicated Web Workers (ONNX runtime for WebAssembly/WebGPU).
* **Packaging:** PWA Web App Manifest + Trusted Web Activity (TWA) via Google Bubblewrap for the Android `.apk`/`.aab`.

---

## 2. Database Schema (Dexie.js)

The schema is normalized for fast local querying without requiring table joins, executed entirely client-side.

```typescript
// Dexie v2 Schema Definition
import Dexie, { Table } from 'dexie';

export class RssDatabase extends Dexie {
  feeds!: Table<any, string>;
  articles!: Table<any, string>;
  articleStates!: Table<any, string>;
  topicClusters!: Table<any, string>;

  constructor() {
    super('PersonalRssDb');
    this.version(2).stores({
      feeds: 'id, url, title, lastPolledAt',
      articles: 'id, feedId, publishedAt', 
      articleStates: 'articleId, feedId, isSaved, isArchived, readPercentage', 
      topicClusters: 'id, *keywords' 
    });
  }
}
export const db = new RssDatabase();

```

---

## 3. Core Feature Implementations

### 3.1 Substack-Style State Tracking (React Hooks)

Instead of Angular Directives, we use a custom React hook (`useReadTracker`) attached to a ref. To prevent React from re-rendering the entire component tree on every pixel scrolled, we bypass state for the scroll handler and write directly to Dexie using a throttled event listener.

```tsx
import { useEffect, RefObject } from 'react';
import throttle from 'lodash/throttle';
import { db } from '../db';

export function useReadTracker(ref: RefObject<HTMLElement>, articleId: string, feedId: string) {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;

    const handleScroll = throttle(async () => {
      const rect = el.getBoundingClientRect();
      const windowHeight = window.innerHeight;
      if (rect.top > windowHeight) return; // Below fold

      const scrolled = windowHeight - rect.top;
      const percentage = Math.floor((scrolled / rect.height) * 100);
      const normalizedPct = Math.min(Math.max(percentage, 0), 100);

      if (normalizedPct > 0) {
        // Fire and forget to IndexedDB - do NOT use React state here to avoid render thrashing
        const state = await db.articleStates.get(articleId);
        if (!state || normalizedPct > state.readPercentage) {
          await db.articleStates.put({
            articleId, feedId, 
            readPercentage: normalizedPct, 
            isSaved: state?.isSaved || false, 
            isArchived: state?.isArchived || false,
            lastInteractionAt: Date.now()
          });
        }
      }
    }, 1000); // Audit every 1 second

    window.addEventListener('scroll', handleScroll);
    return () => window.removeEventListener('scroll', handleScroll);
  }, [articleId, feedId, ref]);
}

```

### 3.2 The Golang Stateless Proxy Layer

The Go backend's sole responsibility is bypassing browser CORS and normalizing XML (RSS 2.0/Atom) into a predictable JSON payload. Go's concurrency model (goroutines) makes it uniquely suited to fan out requests to multiple RSS feeds simultaneously if batching is required.

```go
package main

import (
	"encoding/json"
	"net/http"
	"github.com/mmcdole/gofeed"
)

func fetchFeedHandler(w http.ResponseWriter, r *http.Request) {
	// Enable CORS for the PWA
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Content-Type", "application/json")

	feedURL := r.URL.Query().Get("url")
	if feedURL == "" {
		http.Error(w, "URL parameter required", http.StatusBadRequest)
		return
	}

	fp := gofeed.NewParser()
	feed, err := fp.ParseURL(feedURL)
	if err != nil {
		http.Error(w, "Failed to parse feed", http.StatusInternalServerError)
		return
	}

	// Stream JSON directly to response to minimize memory allocations
	json.NewEncoder(w).Encode(feed)
}

func main() {
	http.HandleFunc("/api/fetch", fetchFeedHandler)
	http.ListenAndServe(":8080", nil)
}

```

### 3.3 On-Device Semantic Clustering (Unsupervised)

Grouping is handled dynamically using an on-device Density-Threshold Graph executed in a Web Worker, preventing the React main thread from freezing during matrix operations.

* **Embedding Model:** `all-MiniLM-L6-v2` (~22MB, cached locally via Service Worker).
* **Algorithm (Worker Thread):**
1. Compute $O(N^2)$ Cosine Similarity matrix for unread articles.
2. Draw graph edges where similarity $> 0.78$.
3. Run Depth-First Search (DFS) to extract connected components (clusters).
4. Run local TF-IDF over the cluster's text to generate 2-3 readable keywords as the topic title.
5. Post message back to React, updating Dexie.



### 3.4 Advanced Reading Ergonomics

* **Bionic Reading:** Implemented as a React utility function that processes sanitized HTML (via `DOMPurify`) before passing it to `dangerouslySetInnerHTML`. It uses Regex to wrap the first 30-40% of words >2 characters long in `<b>` tags.
* **Neural TTS (Podcast Mode):** Integrates the Web Speech API (`window.speechSynthesis`) combined with the `MediaSession` API to allow lock-screen playback controls on Android.

---

## 4. Execution Roadmap

### Phase 1: The App Shell & Pipeline

1. Scaffold React PWA using Vite (`npm create vite@latest rss-pwa --template react-ts`).
2. Add `vite-plugin-pwa` for Service Worker generation and manifest injection.
3. Deploy the Golang CORS proxy (`go mod init rss-proxy`, build, and deploy to serverless).
4. Initialize Dexie.js and build the Feed CRUD UI using `useLiveQuery` from `dexie-react-hooks`.
5. Implement the `useReadTracker` hook and the Save/Archive toggle buttons.

### Phase 2: Edge ML Integration

1. Install `@xenova/transformers`.
2. Configure Vite to support Web Workers natively (`new Worker(new URL('./ml.worker.ts', import.meta.url), { type: 'module' })`).
3. Implement the background vector embedding for incoming articles.
4. Implement the graph clustering algorithm (Cosine Similarity + DFS + TF-IDF) in the worker.

### Phase 3: Ergonomics & Android Port

1. Implement the Bionic Reading formatter.
2. Implement the Web Speech API queue for the Podcast mode.
3. Validate offline functionality (turn off WiFi, ensure the Service Worker intercepts requests and serves the App Shell while `useLiveQuery` pulls cached articles from IndexedDB).
4. Run the deployed PWA URL through Google Bubblewrap to generate the Android `.apk`.

---

## 5. Staff Engineer Notes on Performance

* **React Render Thrashing:** Never put scroll state or read percentages into a `useState` variable at the top level of your reading component. Doing so triggers a VDOM diff on every pixel scrolled. Write telemetry directly to Dexie, and only use React state for deliberate user interactions (like clicking "Save").
* **Web Worker Lifecycle:** Instantiate your Web Workers outside of the React component lifecycle (or wrap them in a singleton pattern/Context). If you put `new Worker()` inside a functional component without a `useRef` or `useEffect` boundary, React will spawn a new OS-level thread on every re-render, instantly crashing the mobile browser.
* **Golang Memory Profiling:** The `gofeed` library is fast, but parsing massive 5MB XML feeds can spike memory. By encoding directly to the `http.ResponseWriter` (`json.NewEncoder(w).Encode(feed)`), we avoid allocating massive byte slices in memory on the backend.
* **Trust the Service Worker Cache:** Utilize the PWA Service Worker `CacheStorage` for the heavy ML model weights (`.onnx` files). Download them once, serve them locally forever. Ensure your Vite build hashes worker files correctly so updates bust the cache.