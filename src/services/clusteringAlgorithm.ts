import type { Article, Cluster, ClusterFile, ReadingState } from '../types/rss';

export const CLUSTER_MODEL_ID = 'Xenova/bge-base-en-v1.5';
export const CLUSTER_POOLING = 'cls' as const;
export const CLUSTER_DISTANCE_THRESHOLD = 0.5;
export const CLUSTER_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
export const CLUSTER_MAX_ARTICLES = 300;
export const CLUSTER_FALLBACK_MIN_ARTICLES = 50;
export const CLUSTER_INPUT_MAX_CHARS = 1500;
export const CLUSTER_CENTERING_MIN_N = 8;

const STOPWORDS = new Set([
  'a', 'about', 'above', 'after', 'again', 'against', 'all', 'also', 'am', 'an', 'and',
  'another', 'any', 'are', 'as', 'at', 'be', 'because', 'been', 'before', 'being', 'below',
  'between', 'both', 'but', 'by', 'can', 'could', 'did', 'do', 'does', 'doing', 'down',
  'during', 'each', 'etc', 'even', 'few', 'for', 'from', 'further', 'get', 'gets', 'getting',
  'got', 'had', 'has', 'have', 'having', 'he', 'her', 'here', 'hers', 'herself', 'him',
  'himself', 'his', 'how', 'however', 'i', 'if', 'in', 'into', 'is', 'it', 'its', 'itself',
  'just', 'like', 'may', 'me', 'might', 'more', 'most', 'much', 'must', 'my', 'myself',
  'no', 'nor', 'not', 'now', 'of', 'off', 'on', 'once', 'only', 'or', 'other', 'our',
  'ours', 'ourselves', 'out', 'over', 'own', 'really', 'same', 'she', 'should', 'so',
  'some', 'still', 'such', 'than', 'that', 'the', 'their', 'theirs', 'them', 'themselves',
  'then', 'there', 'these', 'they', 'this', 'those', 'through', 'to', 'too', 'under',
  'until', 'up', 'very', 'via', 'was', 'we', 'well', 'were', 'what', 'when', 'where',
  'which', 'while', 'who', 'whom', 'why', 'will', 'with', 'would', 'you', 'your', 'yours',
  'yourself', 'yourselves',
  // Common RSS / blog boilerplate
  'actually', 'article', 'articles', 'based', 'best', 'better', 'blog', 'build', 'building',
  'built', 'case', 'cases', 'create', 'creating', 'day', 'days', 'deep', 'digest', 'dive',
  'edition', 'end', 'episode', 'every', 'explained', 'find', 'first', 'follow', 'full',
  'give', 'good', 'great', 'guide', 'help', 'intro', 'introduction', 'keep', 'know', 'last',
  'learn', 'learning', 'look', 'looking', 'made', 'make', 'making', 'many', 'minute',
  'minutes', 'modern', 'need', 'new', 'news', 'next', 'note', 'notes', 'one', 'overview',
  'part', 'post', 'posts', 'put', 'read', 'reading', 'real', 'roundup', 'run', 'see',
  'series', 'set', 'show', 'simple', 'started', 'study', 'summary', 'take', 'tell', 'thing',
  'things', 'thoughts', 'three', 'time', 'today', 'try', 'turn', 'tutorial', 'two',
  'understanding', 'update', 'updates', 'use', 'used', 'using', 'want', 'way', 'ways',
  'week', 'weekly', 'work', 'working', 'works', 'year', 'years',
]);

function stripHtmlForClustering(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Builds the text passed to the embedding model: title plus summary (falling back to stripped
 * article body when summary is sparse), capped at CLUSTER_INPUT_MAX_CHARS.
 */
export function buildClusteringInputText(
  article: Pick<Article, 'title' | 'summary'> & { contentHtml?: string }
): string {
  const title = (article.title ?? '').trim();
  let body = (article.summary ?? '').trim();
  if (body.length < 120 && article.contentHtml) {
    const plainBody = stripHtmlForClustering(article.contentHtml);
    if (plainBody.length > body.length) {
      body = plainBody;
    }
  }
  const combined = body ? `${title}\n${body}`.trim() : title;
  return combined.slice(0, CLUSTER_INPUT_MAX_CHARS);
}

export function normalizeL2(vector: ArrayLike<number>): number[] {
  const len = vector.length;
  const out = new Array<number>(len);
  let sumSq = 0;
  for (let i = 0; i < len; i++) {
    const val = Number(vector[i]);
    const safe = Number.isFinite(val) ? val : 0;
    out[i] = safe;
    sumSq += safe * safe;
  }
  if (sumSq <= 0) {
    return out;
  }
  const invNorm = 1 / Math.sqrt(sumSq);
  for (let i = 0; i < len; i++) {
    out[i] *= invNorm;
  }
  return out;
}

export function dotProduct(a: readonly number[], b: readonly number[]): number {
  const len = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < len; i++) {
    sum += a[i] * b[i];
  }
  return sum;
}

/**
 * Applies dampened batch mean-centering to mitigate embedding anisotropy in dense models.
 * Skipped for small batches (N < CLUSTER_CENTERING_MIN_N) to preserve exact small-set geometry.
 */
export function centerEmbeddings(vectors: readonly number[][]): number[][] {
  const n = vectors.length;
  if (n < CLUSTER_CENTERING_MIN_N) {
    return vectors.map((vec) => [...vec]);
  }

  const dims = vectors[0].length;
  const alpha = 0.85;
  const mean = new Array<number>(dims).fill(0);

  for (const vec of vectors) {
    for (let d = 0; d < dims; d++) {
      mean[d] += vec[d] ?? 0;
    }
  }
  for (let d = 0; d < dims; d++) {
    mean[d] /= n;
  }

  return vectors.map((vec) => {
    const shifted = new Array<number>(dims);
    for (let d = 0; d < dims; d++) {
      shifted[d] = (vec[d] ?? 0) - alpha * mean[d];
    }
    const normalized = normalizeL2(shifted);
    return normalized.some((v) => v !== 0) ? normalized : [...vec];
  });
}

export function filterEligibleArticlesForClustering(
  articles: readonly Article[],
  states: Record<string, ReadingState>,
  now = Date.now(),
  windowMs = CLUSTER_WINDOW_MS,
  maxArticles = CLUSTER_MAX_ARTICLES
): Article[] {
  const cutoff = now - windowMs;
  const eligible = articles.filter((article) => {
    if (!Number.isFinite(article.publishedAt) || article.publishedAt < cutoff) {
      return false;
    }
    const state = states[article.id];
    if (!state) return true;
    if (state.isArchived || state.isNotInterested || state.isDeleted) return false;
    if ((state.readPercentage ?? 0) >= 90) return false;
    return true;
  });

  eligible.sort((a, b) => b.publishedAt - a.publishedAt);
  return eligible.slice(0, maxArticles);
}

/**
 * Selects unread, non-archived, non-not-interested articles for clustering.
 * Prefers the recent 14-day window when it already has enough articles, and otherwise
 * widens to older unread articles so slower blogs and saved archives still cluster.
 */
export function selectArticlesForClustering(
  articles: readonly Article[],
  states: Record<string, ReadingState>,
  now = Date.now(),
  windowMs = CLUSTER_WINDOW_MS,
  maxArticles = CLUSTER_MAX_ARTICLES,
  minRecentArticles = CLUSTER_FALLBACK_MIN_ARTICLES
): Article[] {
  const recent = filterEligibleArticlesForClustering(articles, states, now, windowMs, maxArticles);
  if (recent.length >= minRecentArticles || !Number.isFinite(windowMs)) {
    return recent;
  }
  return filterEligibleArticlesForClustering(articles, states, now, Infinity, maxArticles);
}

interface TokenOccurrence {
  key: string;
  surface: string;
}

interface TermStat {
  tf: number;
  titleHits: number;
  articleIds: Set<string>;
  surfaceCounts: Map<string, number>;
  isBigram: boolean;
  parts: string[];
}

function isAllowedTwoLetterToken(raw: string): boolean {
  if (raw === raw.toUpperCase() && /[A-Z]{2}/.test(raw)) {
    return !STOPWORDS.has(raw.toLowerCase());
  }
  const lower = raw.toLowerCase();
  return lower === 'go' || lower === 'c#' || lower === 'ai' || lower === 'ml' || lower === 'db';
}

function tokenizeSegment(segment: string): TokenOccurrence[] {
  const cleaned = segment
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/&[a-z#0-9]+;/gi, ' ');
  const matches = cleaned.match(
    /[A-Za-z][A-Za-z0-9]*(?:[+#-][A-Za-z0-9]+)*|[A-Za-z]+\+\+|[A-Za-z]+#/g
  );
  if (!matches) return [];

  const tokens: TokenOccurrence[] = [];
  for (const raw of matches) {
    const key = raw.toLowerCase();
    if (raw.length < 2) continue;
    if (raw.length === 2 && !isAllowedTwoLetterToken(raw)) continue;
    if (STOPWORDS.has(key)) continue;
    tokens.push({ key, surface: raw });
  }
  return tokens;
}

function splitIntoPhrasalSegments(text: string): string[] {
  return text
    .split(/[.,;:!?()[\]{}"“”/|\n\r]+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function surfacePreferenceScore(surface: string): number {
  let score = 0;
  if (/[A-Z]/.test(surface)) score += 1;
  // Mixed-case or acronym (SQLite, mRNA, LLM, CRISPR, TypeScript) beats plain Title Case
  if (/[A-Z].*[A-Z]/.test(surface) || /[a-z][A-Z]/.test(surface)) score += 2;
  return score;
}

function pickDisplaySurface(surfaceCounts: Map<string, number>, fallbackKey: string): string {
  let best = fallbackKey;
  let bestWeight = -1;

  for (const [surface, count] of surfaceCounts.entries()) {
    const weight = count + surfacePreferenceScore(surface) * 0.5;
    if (weight > bestWeight) {
      bestWeight = weight;
      best = surface;
    }
  }

  if (best === best.toLowerCase()) {
    return best
      .split(/\s+/)
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(' ');
  }
  return best;
}

function collectArticleTermStats(
  articles: readonly Article[]
): Map<string, TermStat> {
  const stats = new Map<string, TermStat>();

  const recordTerm = (
    key: string,
    surface: string,
    articleId: string,
    weight: number,
    isTitle: boolean,
    isBigram: boolean,
    parts: string[]
  ) => {
    let entry = stats.get(key);
    if (!entry) {
      entry = {
        tf: 0,
        titleHits: 0,
        articleIds: new Set<string>(),
        surfaceCounts: new Map<string, number>(),
        isBigram,
        parts,
      };
      stats.set(key, entry);
    }
    entry.tf += weight;
    if (isTitle) entry.titleHits += 1;
    entry.articleIds.add(articleId);
    entry.surfaceCounts.set(surface, (entry.surfaceCounts.get(surface) ?? 0) + 1);
  };

  for (const article of articles) {
    const sources: Array<{ text: string; weight: number; isTitle: boolean }> = [
      { text: article.title ?? '', weight: 3, isTitle: true },
      { text: article.summary ?? '', weight: 1, isTitle: false },
    ];

    for (const src of sources) {
      for (const segment of splitIntoPhrasalSegments(src.text)) {
        const tokens = tokenizeSegment(segment);
        for (let i = 0; i < tokens.length; i++) {
          const tok = tokens[i];
          recordTerm(tok.key, tok.surface, article.id, src.weight, src.isTitle, false, [tok.key]);

          if (i + 1 < tokens.length) {
            const nextTok = tokens[i + 1];
            if (tok.key !== nextTok.key) {
              const bigramKey = `${tok.key} ${nextTok.key}`;
              const bigramSurface = `${tok.surface} ${nextTok.surface}`;
              recordTerm(
                bigramKey,
                bigramSurface,
                article.id,
                src.weight,
                src.isTitle,
                true,
                [tok.key, nextTok.key]
              );
            }
          }
        }
      }
    }
  }

  return stats;
}

export interface ResolvedArticleTopic {
  id: string;
  label: string;
  keywords?: string[];
  isCluster: boolean;
}

function buildStandaloneTopicId(label: string): string {
  return `topic:${encodeURIComponent(label.trim().toLowerCase())}`;
}

function fallbackTopicLabel(article: Pick<Article, 'title' | 'sourceName'>): string {
  const title = (article.title ?? '').trim();
  if (title.length > 0) {
    return title.length > 42 ? `${title.slice(0, 41).trimEnd()}…` : title;
  }
  const source = (article.sourceName ?? '').trim();
  return source.length > 0 ? source : 'General';
}

function scoreGroupTopicMetadata(
  stats: Map<string, TermStat>,
  groupSize: number,
  documentFrequency: Map<string, number>,
  totalClasses: number,
  exactTitleToAvoid?: string
): { label: string; keywords: string[] } {
  interface ScoredCandidate {
    key: string;
    display: string;
    score: number;
    isBigram: boolean;
    parts: string[];
    articleHits: number;
  }

  const candidates: ScoredCandidate[] = [];

  for (const [key, entry] of stats.entries()) {
    const articleHits = entry.articleIds.size;
    if (entry.isBigram && articleHits < 2 && entry.titleHits < 1) {
      continue;
    }

    const df = documentFrequency.get(key) ?? 1;
    const idf = Math.log(1 + totalClasses / df);
    const coverage = articleHits / Math.max(1, groupSize);
    const coverageBoost = Math.pow(0.25 + 0.75 * coverage, 1.5);
    const bigramBoost = entry.isBigram ? 1.35 : 1.0;
    const score = entry.tf * idf * coverageBoost * bigramBoost;

    candidates.push({
      key,
      display: pickDisplaySurface(entry.surfaceCounts, key),
      score,
      isBigram: entry.isBigram,
      parts: entry.parts,
      articleHits,
    });
  }

  candidates.sort((a, b) => {
    if (Math.abs(b.score - a.score) > 1e-9) return b.score - a.score;
    if (b.articleHits !== a.articleHits) return b.articleHits - a.articleHits;
    return a.display.localeCompare(b.display);
  });

  const chosen: ScoredCandidate[] = [];
  const usedParts = new Set<string>();

  for (const candidate of candidates) {
    if (chosen.length >= 4) break;
    const overlaps = candidate.parts.some((p) => usedParts.has(p));
    if (overlaps) continue;
    chosen.push(candidate);
    for (const p of candidate.parts) {
      usedParts.add(p);
    }
  }

  if (chosen.length === 0) {
    return { label: '', keywords: [] };
  }

  const keywords = chosen.map((c) => c.display);
  const primary = chosen[0];
  const secondary = chosen[1];

  let label: string;
  if (
    !secondary ||
    (primary.isBigram &&
      primary.articleHits >= Math.ceil(groupSize * 0.6) &&
      secondary.score < primary.score * 0.65)
  ) {
    label = primary.display;
  } else {
    label = `${primary.display} · ${secondary.display}`;
  }

  if (
    exactTitleToAvoid &&
    label.trim().toLowerCase() === exactTitleToAvoid.trim().toLowerCase()
  ) {
    const unigram = candidates.find((c) => !c.isBigram);
    if (unigram) {
      label = unigram.display;
    }
  }

  return { label, keywords };
}

/**
 * Generates concise, filter-ready topic labels and keywords for each cluster using
 * class-based TF-IDF (c-TF-IDF) weighted by intra-cluster article coverage.
 */
function buildClusterTopicMetadata(
  clustersMembers: readonly Article[][],
  unclusteredArticles: readonly Article[]
): Array<{ label: string; keywords: string[] }> {
  const clusterStats = clustersMembers.map((members) => collectArticleTermStats(members));
  const backgroundStats = unclusteredArticles.map((art) => collectArticleTermStats([art]));
  const allClassStats = [...clusterStats, ...backgroundStats];
  const totalClasses = Math.max(1, allClassStats.length);

  const documentFrequency = new Map<string, number>();
  for (const classMap of allClassStats) {
    for (const key of classMap.keys()) {
      documentFrequency.set(key, (documentFrequency.get(key) ?? 0) + 1);
    }
  }

  return clusterStats.map((stats, idx) =>
    scoreGroupTopicMetadata(stats, clustersMembers[idx].length, documentFrequency, totalClasses)
  );
}

/**
 * Resolves a topic for every article across Inbox, In Progress, Saved, and Archived:
 * clustered articles use their synced cluster label, while singletons, archived, or
 * completed articles receive a deterministic TF-IDF keyphrase topic.
 */
export function resolveArticleTopics(
  articles: readonly Article[],
  clusters: ClusterFile | null
): Map<string, ResolvedArticleTopic> {
  const topics = new Map<string, ResolvedArticleTopic>();

  if (clusters?.clusters) {
    for (const cluster of clusters.clusters) {
      for (const articleId of cluster.articleIds) {
        if (!topics.has(articleId)) {
          topics.set(articleId, {
            id: cluster.id,
            label: cluster.label,
            keywords: cluster.keywords,
            isCluster: true,
          });
        }
      }
    }
  }

  const unassigned = articles.filter((article) => !topics.has(article.id));
  if (unassigned.length === 0) {
    return topics;
  }

  const allArticleStats = articles.map((article) => ({
    article,
    stats: collectArticleTermStats([article]),
  }));
  const totalClasses = Math.max(1, allArticleStats.length);
  const documentFrequency = new Map<string, number>();

  for (const entry of allArticleStats) {
    for (const key of entry.stats.keys()) {
      documentFrequency.set(key, (documentFrequency.get(key) ?? 0) + 1);
    }
  }

  for (const { article, stats } of allArticleStats) {
    if (topics.has(article.id)) continue;
    const meta = scoreGroupTopicMetadata(stats, 1, documentFrequency, totalClasses, article.title);
    const label = meta.label || fallbackTopicLabel(article);
    topics.set(article.id, {
      id: buildStandaloneTopicId(label),
      label,
      ...(meta.keywords.length > 0 ? { keywords: meta.keywords } : {}),
      isCluster: false,
    });
  }

  return topics;
}

interface ActiveCluster {
  indices: number[];
  size: number;
}

/**
 * Performs mean-centered UPGMA (Average Linkage) Agglomerative Hierarchical Clustering over
 * unit-L2-normalized embeddings, stopping when minimum pairwise average cosine distance > threshold.
 * Assigns concise c-TF-IDF topic labels suitable for FilterBar filtering (falling back to medoid title).
 */
export function clusterArticlesUpgma(
  articles: readonly Article[],
  embeddings: Record<string, number[]>,
  options: { threshold?: number; now?: number } = {}
): ClusterFile {
  const threshold = options.threshold ?? CLUSTER_DISTANCE_THRESHOLD;
  const now = options.now ?? Date.now();

  const rawItems: Array<{ article: Article; vec: number[] }> = [];
  for (const article of articles) {
    const raw = embeddings[article.id];
    if (!Array.isArray(raw) || raw.length === 0) continue;
    const vec = normalizeL2(raw);
    const hasMagnitude = vec.some((v) => v !== 0);
    if (!hasMagnitude) continue;
    rawItems.push({ article, vec });
  }

  const n = rawItems.length;
  if (n < 2) {
    return { updatedAt: now, clusters: [] };
  }

  const centeredVecs = centerEmbeddings(rawItems.map((item) => item.vec));
  const items = rawItems.map((item, idx) => ({
    article: item.article,
    vec: centeredVecs[idx],
  }));

  // Precompute pairwise cosine similarity and distance matrices
  const simMatrix: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(1));
  const distMatrix: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));

  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const sim = Math.max(-1, Math.min(1, dotProduct(items[i].vec, items[j].vec)));
      const dist = Math.max(0, 1 - sim);
      simMatrix[i][j] = sim;
      simMatrix[j][i] = sim;
      distMatrix[i][j] = dist;
      distMatrix[j][i] = dist;
    }
  }

  const active: ActiveCluster[] = items.map((_, idx) => ({
    indices: [idx],
    size: 1,
  }));
  const alive = new Array<boolean>(n).fill(true);

  while (true) {
    let bestI = -1;
    let bestJ = -1;
    let bestDist = Infinity;

    for (let i = 0; i < n; i++) {
      if (!alive[i]) continue;
      for (let j = i + 1; j < n; j++) {
        if (!alive[j]) continue;
        const d = distMatrix[i][j];
        if (d < bestDist - 1e-12) {
          bestDist = d;
          bestI = i;
          bestJ = j;
        }
      }
    }

    if (bestI === -1 || bestJ === -1 || bestDist > threshold) {
      break;
    }

    const sizeA = active[bestI].size;
    const sizeB = active[bestJ].size;
    const mergedSize = sizeA + sizeB;

    // Exact Lance-Williams UPGMA distance update
    for (let k = 0; k < n; k++) {
      if (!alive[k] || k === bestI || k === bestJ) continue;
      const newDist = (sizeA * distMatrix[bestI][k] + sizeB * distMatrix[bestJ][k]) / mergedSize;
      distMatrix[bestI][k] = newDist;
      distMatrix[k][bestI] = newDist;
    }

    active[bestI] = {
      indices: [...active[bestI].indices, ...active[bestJ].indices],
      size: mergedSize,
    };
    alive[bestJ] = false;
  }

  interface PendingCluster {
    medoidArticle: Article;
    memberArticles: Article[];
    maxPublishedAt: number;
  }

  const pendingClusters: PendingCluster[] = [];
  const clusteredIndices = new Set<number>();

  for (let i = 0; i < n; i++) {
    if (!alive[i] || active[i].indices.length < 2) continue;

    const memberIndices = active[i].indices;
    const k = memberIndices.length;

    // Select medoid: highest average cosine similarity to other cluster members
    let medoidIdx = memberIndices[0];
    let bestAvgSim = -Infinity;

    for (const candidateIdx of memberIndices) {
      let sumSim = 0;
      for (const otherIdx of memberIndices) {
        if (otherIdx === candidateIdx) continue;
        sumSim += simMatrix[candidateIdx][otherIdx];
      }
      const avgSim = sumSim / (k - 1);
      const candidateArt = items[candidateIdx].article;
      const medoidArt = items[medoidIdx].article;

      if (
        avgSim > bestAvgSim + 1e-12 ||
        (Math.abs(avgSim - bestAvgSim) <= 1e-12 &&
          (candidateArt.publishedAt > medoidArt.publishedAt ||
            (candidateArt.publishedAt === medoidArt.publishedAt &&
              candidateArt.id < medoidArt.id)))
      ) {
        bestAvgSim = avgSim;
        medoidIdx = candidateIdx;
      }
    }

    const sortedMembers = [...memberIndices].sort((aIdx, bIdx) => {
      const diff = items[bIdx].article.publishedAt - items[aIdx].article.publishedAt;
      return diff !== 0 ? diff : items[aIdx].article.id.localeCompare(items[bIdx].article.id);
    });

    for (const idx of sortedMembers) {
      clusteredIndices.add(idx);
    }

    const medoidArticle = items[medoidIdx].article;
    const memberArticles = sortedMembers.map((idx) => items[idx].article);
    const maxPublishedAt = memberArticles.reduce(
      (maxTs, art) => Math.max(maxTs, art.publishedAt),
      0
    );

    pendingClusters.push({
      medoidArticle,
      memberArticles,
      maxPublishedAt,
    });
  }

  const unclusteredArticles = items
    .filter((_, idx) => !clusteredIndices.has(idx))
    .map((item) => item.article);
  const topicMeta = buildClusterTopicMetadata(
    pendingClusters.map((c) => c.memberArticles),
    unclusteredArticles
  );

  // Disambiguate duplicate topic labels if two clusters get identical keyphrases
  const labelCounts = new Map<string, number>();
  for (const meta of topicMeta) {
    if (!meta.label) continue;
    labelCounts.set(meta.label, (labelCounts.get(meta.label) ?? 0) + 1);
  }

  const outputClusters: Array<Cluster & { maxPublishedAt: number }> = pendingClusters.map(
    (entry, idx) => {
      const meta = topicMeta[idx];
      let label = meta.label || entry.medoidArticle.title;
      if (meta.label && (labelCounts.get(meta.label) ?? 0) > 1 && meta.keywords[2]) {
        label = `${meta.label} (${meta.keywords[2]})`;
      }
      return {
        id: `cluster-${entry.medoidArticle.id}`,
        label,
        articleIds: entry.memberArticles.map((art) => art.id),
        ...(meta.keywords.length > 0 ? { keywords: meta.keywords } : {}),
        medoidTitle: entry.medoidArticle.title,
        maxPublishedAt: entry.maxPublishedAt,
      };
    }
  );

  outputClusters.sort((a, b) => {
    const diff = b.maxPublishedAt - a.maxPublishedAt;
    return diff !== 0 ? diff : a.id.localeCompare(b.id);
  });

  return {
    updatedAt: now,
    clusters: outputClusters.map(({ id, label, articleIds, keywords, medoidTitle }) => ({
      id,
      label,
      articleIds,
      ...(keywords ? { keywords } : {}),
      ...(medoidTitle ? { medoidTitle } : {}),
    })),
  };
}
