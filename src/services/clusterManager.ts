import type { PlatformAdapter } from '../platform/adapter';
import { useRssStore } from '../store/useRssStore';
import type { Article, ClusterFile, ReadingState } from '../types/rss';
import type {
  ClusterWorkerRequest,
  ClusterWorkerResponse,
} from './cluster.worker';
import {
  CLUSTER_DISTANCE_THRESHOLD,
  CLUSTER_MODEL_ID,
  buildClusteringInputText,
  selectArticlesForClustering,
} from './clusteringAlgorithm';

export const EMBEDDINGS_CACHE_FILE = 'embeddings.json';
const CLUSTERS_FILE = 'clusters.json';

export interface EmbeddingsCacheFile {
  modelId: string;
  updatedAt: number;
  vectors: Record<string, number[]>;
}

export type ClusterWorkerExecutor = (
  request: ClusterWorkerRequest
) => Promise<ClusterWorkerResponse>;

export interface RunClusteringResult {
  skipped: boolean;
  reason?:
    | 'not_mac_desktop'
    | 'auto_disabled'
    | 'cancelled'
    | 'worker_unavailable'
    | 'no_eligible_articles';
  embeddedNewCount: number;
  eligibleCount: number;
  clusterFile: ClusterFile | null;
}

let activeWorker: Worker | null = null;
let activeInFlightCancel: (() => void) | null = null;
let nextRequestId = 1;
let cancelGeneration = 0;
let clusterQueue: Promise<unknown> = Promise.resolve();

export function isMacClusteringSupported(adapter: PlatformAdapter): boolean {
  return adapter.deviceId === 'mac' && adapter.isDesktop;
}

export function isAutoClusteringEnabled(): boolean {
  return useRssStore.getState().autoClusteringEnabled;
}

export function setAutoClusteringEnabled(enabled: boolean): void {
  useRssStore.getState().setAutoClusteringEnabled(enabled);
}

/**
 * Stops any running or queued macOS clustering job and terminates the Web Worker.
 */
export function stopMacClustering(): boolean {
  const wasRunning =
    useRssStore.getState().isClusteringRunning ||
    activeWorker !== null ||
    activeInFlightCancel !== null;
  cancelGeneration++;

  const cancelInFlight = activeInFlightCancel;
  activeInFlightCancel = null;
  if (cancelInFlight) {
    cancelInFlight();
  }

  if (activeWorker) {
    activeWorker.terminate();
    activeWorker = null;
  }

  useRssStore.getState().setClusteringRunning(false);
  return wasRunning;
}

function defaultWorkerExecutor(
  request: ClusterWorkerRequest
): Promise<ClusterWorkerResponse> {
  if (typeof Worker === 'undefined') {
    return Promise.resolve({
      requestId: request.requestId,
      ok: false,
      error: 'Web Worker is unavailable in this environment.',
    });
  }

  if (!activeWorker) {
    activeWorker = new Worker(new URL('./cluster.worker.ts', import.meta.url), {
      type: 'module',
    });
  }

  const worker = activeWorker;

  return new Promise<ClusterWorkerResponse>((resolve) => {
    let settled = false;

    const finish = (response: ClusterWorkerResponse) => {
      if (settled) return;
      settled = true;
      if (activeInFlightCancel === cancelFromStop) {
        activeInFlightCancel = null;
      }
      worker.removeEventListener('message', handleMessage);
      worker.removeEventListener('error', handleError);
      resolve(response);
    };

    const handleMessage = (event: MessageEvent<ClusterWorkerResponse>) => {
      if (!event.data || event.data.requestId !== request.requestId) return;
      finish(event.data);
    };

    const handleError = (err: ErrorEvent) => {
      activeWorker?.terminate();
      activeWorker = null;
      finish({
        requestId: request.requestId,
        ok: false,
        error: err.message || 'Clustering worker error',
      });
    };

    const cancelFromStop = () => {
      finish({
        requestId: request.requestId,
        ok: false,
        error: 'Clustering stopped by user.',
      });
    };

    activeInFlightCancel = cancelFromStop;
    worker.addEventListener('message', handleMessage);
    worker.addEventListener('error', handleError);
    worker.postMessage(request);
  });
}

export function resetClusterWorkerForTests(): void {
  stopMacClustering();
  clusterQueue = Promise.resolve();
}

export async function loadEmbeddingsCache(
  adapter: PlatformAdapter
): Promise<Record<string, number[]>> {
  if (!adapter.readLocalAppDataFile) return {};
  const raw = await adapter.readLocalAppDataFile(EMBEDDINGS_CACHE_FILE);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Partial<EmbeddingsCacheFile>;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.modelId !== CLUSTER_MODEL_ID ||
      !parsed.vectors ||
      typeof parsed.vectors !== 'object'
    ) {
      return {};
    }
    const clean: Record<string, number[]> = {};
    for (const [id, vec] of Object.entries(parsed.vectors)) {
      if (Array.isArray(vec) && vec.length > 0 && vec.every((v) => typeof v === 'number')) {
        clean[id] = vec;
      }
    }
    return clean;
  } catch {
    return {};
  }
}

export async function saveEmbeddingsCache(
  adapter: PlatformAdapter,
  vectors: Record<string, number[]>,
  now = Date.now()
): Promise<void> {
  if (!adapter.writeLocalAppDataFile) return;
  const payload: EmbeddingsCacheFile = {
    modelId: CLUSTER_MODEL_ID,
    updatedAt: now,
    vectors,
  };
  await adapter.writeLocalAppDataFile(EMBEDDINGS_CACHE_FILE, JSON.stringify(payload));
}

export interface RunMacClusteringOptions {
  now?: number;
  threshold?: number;
  manual?: boolean;
  forceReembed?: boolean;
  articles?: readonly Article[];
  states?: Record<string, ReadingState>;
  workerExecutor?: ClusterWorkerExecutor;
}

async function executeMacClustering(
  adapter: PlatformAdapter,
  options: RunMacClusteringOptions = {},
  queuedGeneration = cancelGeneration
): Promise<RunClusteringResult> {
  if (!isMacClusteringSupported(adapter)) {
    return {
      skipped: true,
      reason: 'not_mac_desktop',
      embeddedNewCount: 0,
      eligibleCount: 0,
      clusterFile: null,
    };
  }

  if (queuedGeneration !== cancelGeneration) {
    return {
      skipped: true,
      reason: 'cancelled',
      embeddedNewCount: 0,
      eligibleCount: 0,
      clusterFile: null,
    };
  }

  if (!options.manual && !isAutoClusteringEnabled()) {
    return {
      skipped: true,
      reason: 'auto_disabled',
      embeddedNewCount: 0,
      eligibleCount: 0,
      clusterFile: null,
    };
  }

  const now = options.now ?? Date.now();
  const threshold = options.threshold ?? CLUSTER_DISTANCE_THRESHOLD;
  const store = useRssStore.getState();
  const allArticles = options.articles ?? store.articles;
  const allStates = options.states ?? store.articleStates;

  // PDFs are intentionally excluded from clustering; only articles participate.
  const eligible = selectArticlesForClustering(allArticles, allStates, now);

  if (eligible.length < 2) {
    const emptyClusters: ClusterFile = { updatedAt: now, clusters: [] };
    if (options.forceReembed) {
      await saveEmbeddingsCache(adapter, {}, now);
    }
    await adapter.writeTextFile(CLUSTERS_FILE, JSON.stringify(emptyClusters, null, 2));
    useRssStore.getState().setClusters(emptyClusters);
    return {
      skipped: false,
      reason: 'no_eligible_articles',
      embeddedNewCount: 0,
      eligibleCount: eligible.length,
      clusterFile: emptyClusters,
    };
  }

  const existingVectors = options.forceReembed ? {} : await loadEmbeddingsCache(adapter);
  if (queuedGeneration !== cancelGeneration) {
    return {
      skipped: true,
      reason: 'cancelled',
      embeddedNewCount: 0,
      eligibleCount: eligible.length,
      clusterFile: null,
    };
  }

  const itemsToEmbed: Array<{ id: string; text: string }> = [];
  for (const article of eligible) {
    if (!existingVectors[article.id]) {
      itemsToEmbed.push({
        id: article.id,
        text: buildClusteringInputText(article),
      });
    }
  }

  const executor = options.workerExecutor ?? defaultWorkerExecutor;
  const request: ClusterWorkerRequest = {
    requestId: nextRequestId++,
    itemsToEmbed,
    eligibleArticles: eligible,
    cachedEmbeddings: existingVectors,
    threshold,
    now,
  };

  store.setClusteringRunning(true);
  let response: ClusterWorkerResponse;
  try {
    response = await executor(request);
  } finally {
    store.setClusteringRunning(false);
  }

  if (queuedGeneration !== cancelGeneration) {
    return {
      skipped: true,
      reason: 'cancelled',
      embeddedNewCount: 0,
      eligibleCount: eligible.length,
      clusterFile: null,
    };
  }

  if (!response.ok) {
    if (response.error === 'Clustering stopped by user.') {
      return {
        skipped: true,
        reason: 'cancelled',
        embeddedNewCount: 0,
        eligibleCount: eligible.length,
        clusterFile: null,
      };
    }
    if (response.error.includes('unavailable')) {
      return {
        skipped: true,
        reason: 'worker_unavailable',
        embeddedNewCount: 0,
        eligibleCount: eligible.length,
        clusterFile: null,
      };
    }
    throw new Error(response.error);
  }

  // Prune vectors for deleted/pruned articles while retaining active ones
  const currentArticleIds = new Set(allArticles.map((a) => a.id));
  const mergedVectors: Record<string, number[]> = {};
  for (const [id, vec] of Object.entries(existingVectors)) {
    if (currentArticleIds.has(id)) {
      mergedVectors[id] = vec;
    }
  }
  for (const [id, vec] of Object.entries(response.newEmbeddings)) {
    mergedVectors[id] = vec;
  }

  await saveEmbeddingsCache(adapter, mergedVectors, now);
  await adapter.writeTextFile(CLUSTERS_FILE, JSON.stringify(response.clusterFile, null, 2));
  useRssStore.getState().setClusters(response.clusterFile);

  return {
    skipped: false,
    embeddedNewCount: Object.keys(response.newEmbeddings).length,
    eligibleCount: eligible.length,
    clusterFile: response.clusterFile,
  };
}

/**
 * Runs macOS-only article embedding & UPGMA clustering inside a Web Worker.
 * Serialized so concurrent refreshes coalesce cleanly.
 */
export function runMacClustering(
  adapter: PlatformAdapter,
  options: RunMacClusteringOptions = {}
): Promise<RunClusteringResult> {
  const queuedGeneration = cancelGeneration;
  const next = clusterQueue
    .catch(() => undefined)
    .then(() => executeMacClustering(adapter, options, queuedGeneration));
  clusterQueue = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

/**
 * Stops any running clustering job, clears synced `clusters.json` and store clusters,
 * and optionally clears the local macOS `embeddings.json` cache.
 */
export function deleteAllClusters(
  adapter: PlatformAdapter,
  options: { clearEmbeddings?: boolean; now?: number } = {}
): Promise<ClusterFile> {
  stopMacClustering();
  const clearGen = cancelGeneration;
  const now = options.now ?? Date.now();
  const shouldClearEmbeddings = options.clearEmbeddings ?? true;

  const next = clusterQueue
    .catch(() => undefined)
    .then(async () => {
      const emptyClusters: ClusterFile = { updatedAt: now, clusters: [] };
      if (clearGen !== cancelGeneration) {
        return emptyClusters;
      }
      await adapter.writeTextFile(CLUSTERS_FILE, JSON.stringify(emptyClusters, null, 2));
      useRssStore.getState().setClusters(emptyClusters);
      if (shouldClearEmbeddings && isMacClusteringSupported(adapter)) {
        await saveEmbeddingsCache(adapter, {}, now);
      }
      return emptyClusters;
    });

  clusterQueue = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

/**
 * Deletes all existing clusters (and by default clears cached embeddings) and immediately
 * runs a fresh macOS clustering pass.
 */
export async function redoMacClustering(
  adapter: PlatformAdapter,
  options: Omit<RunMacClusteringOptions, 'manual'> = {}
): Promise<RunClusteringResult> {
  if (!isMacClusteringSupported(adapter)) {
    return {
      skipped: true,
      reason: 'not_mac_desktop',
      embeddedNewCount: 0,
      eligibleCount: 0,
      clusterFile: null,
    };
  }

  const now = options.now ?? Date.now();
  const forceReembed = options.forceReembed ?? true;
  await deleteAllClusters(adapter, { clearEmbeddings: forceReembed, now });
  return runMacClustering(adapter, {
    ...options,
    now,
    manual: true,
    forceReembed,
  });
}

/**
 * Immediately removes deleted article IDs from synced `clusters.json` / store state and
 * prunes unsaved deleted vectors from the local macOS `embeddings.json` cache.
 */
export async function removeArticlesFromClustersAndCache(
  adapter: PlatformAdapter,
  removedFromClustersIds: ReadonlySet<string>,
  deleteVectorsIds: ReadonlySet<string>,
  now = Date.now()
): Promise<void> {
  if (removedFromClustersIds.size === 0 && deleteVectorsIds.size === 0) return;

  const store = useRssStore.getState();
  let currentClusters = store.clusters;
  if (!currentClusters) {
    const raw = await adapter.readTextFile(CLUSTERS_FILE);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as ClusterFile;
        if (parsed && Array.isArray(parsed.clusters)) {
          currentClusters = parsed;
        }
      } catch {
        currentClusters = null;
      }
    }
  }

  if (currentClusters && removedFromClustersIds.size > 0) {
    let changed = false;
    const filteredClusters = currentClusters.clusters
      .map((cluster) => {
        const nextIds = cluster.articleIds.filter((id) => !removedFromClustersIds.has(id));
        if (nextIds.length !== cluster.articleIds.length) {
          changed = true;
        }
        return { ...cluster, articleIds: nextIds };
      })
      .filter((cluster) => cluster.articleIds.length >= 2);

    if (changed || filteredClusters.length !== currentClusters.clusters.length) {
      const nextClusterFile: ClusterFile = {
        updatedAt: now,
        clusters: filteredClusters,
      };
      await adapter.writeTextFile(CLUSTERS_FILE, JSON.stringify(nextClusterFile, null, 2));
      store.setClusters(nextClusterFile);
    }
  }

  if (deleteVectorsIds.size > 0 && isMacClusteringSupported(adapter)) {
    const existingVectors = await loadEmbeddingsCache(adapter);
    let vectorChanged = false;
    for (const id of deleteVectorsIds) {
      if (id in existingVectors) {
        delete existingVectors[id];
        vectorChanged = true;
      }
    }
    if (vectorChanged) {
      await saveEmbeddingsCache(adapter, existingVectors, now);
    }
  }
}
