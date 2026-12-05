import { env, pipeline, type FeatureExtractionPipeline } from '@huggingface/transformers';
import {
  CLUSTER_MODEL_ID,
  CLUSTER_POOLING,
  clusterArticlesUpgma,
  normalizeL2,
} from './clusteringAlgorithm';
import type { Article, ClusterFile } from '../types/rss';

export interface ClusterWorkerRequest {
  requestId: number;
  itemsToEmbed: Array<{ id: string; text: string }>;
  eligibleArticles: Article[];
  cachedEmbeddings: Record<string, number[]>;
  threshold?: number;
  now?: number;
}

export interface ClusterWorkerSuccessResponse {
  requestId: number;
  ok: true;
  newEmbeddings: Record<string, number[]>;
  clusterFile: ClusterFile;
  modelId: string;
}

export interface ClusterWorkerErrorResponse {
  requestId: number;
  ok: false;
  error: string;
}

export type ClusterWorkerResponse =
  | ClusterWorkerSuccessResponse
  | ClusterWorkerErrorResponse;

let extractorPromise: Promise<FeatureExtractionPipeline> | null = null;

async function getExtractor(): Promise<FeatureExtractionPipeline> {
  if (!extractorPromise) {
    env.allowLocalModels = false;
    env.useBrowserCache = true;
    extractorPromise = pipeline('feature-extraction', CLUSTER_MODEL_ID, {
      dtype: 'q8',
    }).catch((err) => {
      extractorPromise = null;
      throw err;
    });
  }
  return extractorPromise;
}

const EMBED_BATCH_SIZE = 16;

async function embedTexts(
  items: Array<{ id: string; text: string }>
): Promise<Record<string, number[]>> {
  if (items.length === 0) return {};

  const extractor = await getExtractor();
  const result: Record<string, number[]> = {};

  for (let i = 0; i < items.length; i += EMBED_BATCH_SIZE) {
    const batch = items.slice(i, i + EMBED_BATCH_SIZE);
    const texts = batch.map((item) => item.text);
    const tensor = await extractor(texts, {
      pooling: CLUSTER_POOLING,
      normalize: true,
    });

    const rows = tensor.tolist() as number[][];
    for (let j = 0; j < batch.length; j++) {
      const vec = rows[j];
      if (Array.isArray(vec) && vec.length > 0) {
        result[batch[j].id] = normalizeL2(vec);
      }
    }
  }

  return result;
}

self.addEventListener('message', (event: MessageEvent<ClusterWorkerRequest>) => {
  const payload = event.data;
  if (!payload || typeof payload.requestId !== 'number') return;

  void (async () => {
    try {
      const newEmbeddings = await embedTexts(payload.itemsToEmbed);
      const mergedEmbeddings: Record<string, number[]> = {
        ...payload.cachedEmbeddings,
        ...newEmbeddings,
      };
      const clusterFile = clusterArticlesUpgma(
        payload.eligibleArticles,
        mergedEmbeddings,
        {
          threshold: payload.threshold,
          now: payload.now,
        }
      );

      const response: ClusterWorkerSuccessResponse = {
        requestId: payload.requestId,
        ok: true,
        newEmbeddings,
        clusterFile,
        modelId: CLUSTER_MODEL_ID,
      };
      self.postMessage(response);
    } catch (err) {
      const response: ClusterWorkerErrorResponse = {
        requestId: payload.requestId,
        ok: false,
        error: err instanceof Error ? err.message : 'Clustering worker failed',
      };
      self.postMessage(response);
    }
  })();
});
