import type { Article, Cluster, ClusterFile, ReadingState } from '../types/rss';

export const CLUSTER_MODEL_ID = 'Xenova/bge-base-en-v1.5';
export const CLUSTER_POOLING = 'cls' as const;
export const CLUSTER_EMBEDDING_VERSION = 2;
export const CLUSTER_DISTANCE_THRESHOLD = 0.42;
export const CLUSTER_MAX_PAIRWISE_DISTANCE_DELTA = 0.14;
export const CLUSTER_MAX_SIZE = 12;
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
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/\b(?:continue reading|read more)\b(?:\s*\.\.\.|…)?/gi, ' ')
    .replace(/\bthe post\b[\s\S]*?\bappeared first on\b[^.]*\./gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Builds the text passed to the embedding model: title plus cleaned summary (falling back to
 * stripped article body when summary is sparse), avoiding title duplication and capped at
 * CLUSTER_INPUT_MAX_CHARS.
 */
export function buildClusteringInputText(
  article: Pick<Article, 'title' | 'summary'> & { contentHtml?: string }
): string {
  const title = stripHtmlForClustering(article.title ?? '');
  let body = stripHtmlForClustering(article.summary ?? '');
  if (body.length < 350 && article.contentHtml) {
    const plainBody = stripHtmlForClustering(article.contentHtml);
    if (plainBody.length > body.length) {
      body = plainBody;
    }
  }
  if (title && body.toLowerCase().startsWith(title.toLowerCase())) {
    body = body.slice(title.length).replace(/^[\s:–—-]+/, '').trim();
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
 * Applies adaptive batch mean-centering to mitigate embedding anisotropy in dense models.
 * Skipped for small batches (N < CLUSTER_CENTERING_MIN_N) to preserve exact small-set geometry,
 * and softened when nearly all vectors already point in one narrow direction.
 */
export function centerEmbeddings(vectors: readonly number[][]): number[][] {
  const n = vectors.length;
  if (n < CLUSTER_CENTERING_MIN_N) {
    return vectors.map((vec) => [...vec]);
  }

  const dims = vectors[0].length;
  const mean = new Array<number>(dims).fill(0);

  for (const vec of vectors) {
    for (let d = 0; d < dims; d++) {
      mean[d] += vec[d] ?? 0;
    }
  }
  let meanNormSq = 0;
  for (let d = 0; d < dims; d++) {
    mean[d] /= n;
    meanNormSq += mean[d] * mean[d];
  }
  const meanNorm = Math.sqrt(meanNormSq);
  const alpha =
    meanNorm > 0.94 ? Math.max(0.5, 0.9 - (meanNorm - 0.94) * 5) : 0.9;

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

function normalizePartKey(part: string): string {
  if (part.length > 4 && part.endsWith('ies')) {
    return `${part.slice(0, -3)}y`;
  }
  if (part.length > 3 && part.endsWith('s') && !part.endsWith('ss')) {
    return part.slice(0, -1);
  }
  return part;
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
    const cleanTitle = stripHtmlForClustering(article.title ?? '');
    let cleanSummary = stripHtmlForClustering(article.summary ?? '');
    if (cleanSummary.length < 100 && article.contentHtml) {
      const plainBody = stripHtmlForClustering(article.contentHtml).slice(0, 600);
      if (plainBody.length > cleanSummary.length) {
        cleanSummary = plainBody;
      }
    }

    const sources: Array<{ text: string; weight: number; isTitle: boolean; maxPerArticle: number }> = [
      { text: cleanTitle, weight: 3, isTitle: true, maxPerArticle: 6 },
      { text: cleanSummary, weight: 1, isTitle: false, maxPerArticle: 2.5 },
    ];

    for (const src of sources) {
      const perArticleAdded = new Map<string, number>();
      for (const segment of splitIntoPhrasalSegments(src.text)) {
        const tokens = tokenizeSegment(segment);
        for (let i = 0; i < tokens.length; i++) {
          const tok = tokens[i];
          const prevWeight = perArticleAdded.get(tok.key) ?? 0;
          if (prevWeight < src.maxPerArticle) {
            const delta = Math.min(src.weight, src.maxPerArticle - prevWeight);
            perArticleAdded.set(tok.key, prevWeight + delta);
            recordTerm(tok.key, tok.surface, article.id, delta, src.isTitle, false, [tok.key]);
          }

          if (i + 1 < tokens.length) {
            const nextTok = tokens[i + 1];
            if (tok.key !== nextTok.key) {
              const bigramKey = `${tok.key} ${nextTok.key}`;
              const bigramSurface = `${tok.surface} ${nextTok.surface}`;
              const prevBigramWeight = perArticleAdded.get(bigramKey) ?? 0;
              if (prevBigramWeight < src.maxPerArticle) {
                const delta = Math.min(src.weight, src.maxPerArticle - prevBigramWeight);
                perArticleAdded.set(bigramKey, prevBigramWeight + delta);
                recordTerm(
                  bigramKey,
                  bigramSurface,
                  article.id,
                  delta,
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
    const sharedBoost = groupSize >= 2 && articleHits >= 2 ? 2.2 : 1.0;
    const bigramBoost = entry.isBigram ? 1.35 : 1.0;
    const score = entry.tf * idf * coverageBoost * sharedBoost * bigramBoost;

    candidates.push({
      key,
      display: pickDisplaySurface(entry.surfaceCounts, key),
      score,
      isBigram: entry.isBigram,
      parts: entry.parts,
      articleHits,
    });
  }

  const sharedCandidates =
    groupSize >= 2 ? candidates.filter((c) => c.articleHits >= 2) : [];
  const pool = sharedCandidates.length > 0 ? sharedCandidates : candidates;

  pool.sort((a, b) => {
    if (Math.abs(b.score - a.score) > 1e-9) return b.score - a.score;
    if (b.articleHits !== a.articleHits) return b.articleHits - a.articleHits;
    return a.display.localeCompare(b.display);
  });

  const chosen: ScoredCandidate[] = [];
  const usedParts = new Set<string>();

  for (const candidate of pool) {
    if (chosen.length >= 4) break;
    const normalizedParts = candidate.parts.map(normalizePartKey);
    const overlaps = normalizedParts.some((p) => usedParts.has(p));
    if (overlaps) continue;
    chosen.push(candidate);
    for (const p of normalizedParts) {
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
 * Computes L2-normalized IDF-weighted lexical vectors per article so shared domain terminology
 * can gently reinforce borderline semantic matches without penalizing synonyms.
 */
function buildLexicalVectors(articles: readonly Article[]): Array<Map<string, number>> {
  const n = articles.length;
  const perArticleStats = articles.map((article) => collectArticleTermStats([article]));
  const df = new Map<string, number>();

  for (const stats of perArticleStats) {
    for (const key of stats.keys()) {
      df.set(key, (df.get(key) ?? 0) + 1);
    }
  }

  return perArticleStats.map((stats) => {
    const vec = new Map<string, number>();
    let normSq = 0;
    for (const [key, entry] of stats.entries()) {
      const docFreq = df.get(key) ?? 1;
      if (docFreq >= n && n >= 4) continue;
      const idf = Math.log(1 + n / docFreq);
      const val = entry.tf * idf * (entry.isBigram ? 1.25 : 1.0);
      if (val > 0) {
        vec.set(key, val);
        normSq += val * val;
      }
    }
    if (normSq > 0) {
      const invNorm = 1 / Math.sqrt(normSq);
      for (const [key, val] of vec.entries()) {
        vec.set(key, val * invNorm);
      }
    }
    return vec;
  });
}

function sparseCosineSimilarity(a: Map<string, number>, b: Map<string, number>): number {
  if (a.size === 0 || b.size === 0) return 0;
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
  let sum = 0;
  for (const [key, val] of smaller.entries()) {
    const other = larger.get(key);
    if (other !== undefined) {
      sum += val * other;
    }
  }
  return Math.max(0, Math.min(1, sum));
}

function computeNormalizedCentroid(
  memberIndices: readonly number[],
  items: ReadonlyArray<{ vec: number[] }>,
  excludeIdx = -1
): number[] {
  const dims = items[0].vec.length;
  const sum = new Array<number>(dims).fill(0);
  let count = 0;
  for (const idx of memberIndices) {
    if (idx === excludeIdx) continue;
    const v = items[idx].vec;
    for (let d = 0; d < dims; d++) {
      sum[d] += v[d];
    }
    count++;
  }
  if (count === 0) return sum;
  return normalizeL2(sum);
}

/**
 * Performs mean-centered, coherence-constrained UPGMA Agglomerative Hierarchical Clustering
 * with bounded pairwise diameter, centroid reassignment, and outlier pruning over
 * unit-L2-normalized embeddings. Assigns concise c-TF-IDF topic labels and orders cluster
 * members by relevance to the cluster.
 */
export function clusterArticlesUpgma(
  articles: readonly Article[],
  embeddings: Record<string, number[]>,
  options: { threshold?: number; now?: number } = {}
): ClusterFile {
  const threshold = options.threshold ?? CLUSTER_DISTANCE_THRESHOLD;
  const maxPairwiseDist = Math.min(0.65, threshold + CLUSTER_MAX_PAIRWISE_DISTANCE_DELTA);
  const minCentroidSim = Math.max(0.45, 1 - threshold);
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
  const lexicalVecs = buildLexicalVectors(items.map((item) => item.article));

  // Precompute pairwise similarity, average distance, and max pairwise distance matrices
  const simMatrix: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(1));
  const distMatrix: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  const maxDistMatrix: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));

  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const semanticSim = Math.max(-1, Math.min(1, dotProduct(items[i].vec, items[j].vec)));
      const lexSim =
        semanticSim >= 0.42 ? sparseCosineSimilarity(lexicalVecs[i], lexicalVecs[j]) : 0;
      const blendedSim = Math.min(
        1,
        semanticSim + 0.08 * lexSim * Math.min(1, Math.max(0, semanticSim) / 0.55)
      );
      const dist = Math.max(0, 1 - blendedSim);
      simMatrix[i][j] = blendedSim;
      simMatrix[j][i] = blendedSim;
      distMatrix[i][j] = dist;
      distMatrix[j][i] = dist;
      maxDistMatrix[i][j] = dist;
      maxDistMatrix[j][i] = dist;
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
        const avgDist = distMatrix[i][j];
        const maxDist = maxDistMatrix[i][j];
        const mergedSize = active[i].size + active[j].size;
        const effectiveThreshold =
          mergedSize > CLUSTER_MAX_SIZE ? threshold * 0.72 : threshold;
        const effectiveMaxDist =
          mergedSize > CLUSTER_MAX_SIZE ? maxPairwiseDist * 0.8 : maxPairwiseDist;

        if (avgDist > effectiveThreshold + 1e-12 || maxDist > effectiveMaxDist + 1e-12) {
          continue;
        }
        if (avgDist < bestDist - 1e-12) {
          bestDist = avgDist;
          bestI = i;
          bestJ = j;
        }
      }
    }

    if (bestI === -1 || bestJ === -1) {
      break;
    }

    const sizeA = active[bestI].size;
    const sizeB = active[bestJ].size;
    const mergedSize = sizeA + sizeB;

    // Exact Lance-Williams UPGMA average distance + complete-linkage max diameter update
    for (let k = 0; k < n; k++) {
      if (!alive[k] || k === bestI || k === bestJ) continue;
      const newAvgDist = (sizeA * distMatrix[bestI][k] + sizeB * distMatrix[bestJ][k]) / mergedSize;
      const newMaxDist = Math.max(maxDistMatrix[bestI][k], maxDistMatrix[bestJ][k]);
      distMatrix[bestI][k] = newAvgDist;
      distMatrix[k][bestI] = newAvgDist;
      maxDistMatrix[bestI][k] = newMaxDist;
      maxDistMatrix[k][bestI] = newMaxDist;
    }

    active[bestI] = {
      indices: [...active[bestI].indices, ...active[bestJ].indices],
      size: mergedSize,
    };
    alive[bestJ] = false;
  }

  // Extract initial clusters (size >= 2)
  let refinedClusters: number[][] = [];
  for (let i = 0; i < n; i++) {
    if (alive[i] && active[i].indices.length >= 2) {
      refinedClusters.push([...active[i].indices]);
    }
  }

  // Pass 1: Centroid-based reassignment to fix greedy hierarchical merge boundaries
  for (let pass = 0; pass < 3 && refinedClusters.length > 1; pass++) {
    let movedAny = false;
    const centroids = refinedClusters.map((members) =>
      computeNormalizedCentroid(members, items)
    );

    for (let cIdx = 0; cIdx < refinedClusters.length; cIdx++) {
      const members = refinedClusters[cIdx];
      if (members.length < 2) continue;

      for (const memberIdx of [...members]) {
        if (refinedClusters[cIdx].length < 2) break;
        const ownCentroid = computeNormalizedCentroid(refinedClusters[cIdx], items, memberIdx);
        const ownSim = dotProduct(items[memberIdx].vec, ownCentroid);

        let bestTargetCluster = -1;
        let bestTargetSim = ownSim + 0.03;

        for (let targetIdx = 0; targetIdx < refinedClusters.length; targetIdx++) {
          if (targetIdx === cIdx) continue;
          const targetMembers = refinedClusters[targetIdx];
          if (targetMembers.length < 2) continue;

          const candSim = dotProduct(items[memberIdx].vec, centroids[targetIdx]);
          if (candSim <= bestTargetSim) continue;

          let sumDist = 0;
          let maxDist = 0;
          for (const otherIdx of targetMembers) {
            const d = 1 - simMatrix[memberIdx][otherIdx];
            sumDist += d;
            if (d > maxDist) maxDist = d;
          }
          const avgDist = sumDist / targetMembers.length;
          if (avgDist <= threshold + 1e-9 && maxDist <= maxPairwiseDist + 1e-9) {
            bestTargetSim = candSim;
            bestTargetCluster = targetIdx;
          }
        }

        if (bestTargetCluster !== -1) {
          refinedClusters[cIdx] = refinedClusters[cIdx].filter((idx) => idx !== memberIdx);
          refinedClusters[bestTargetCluster].push(memberIdx);
          centroids[cIdx] = computeNormalizedCentroid(refinedClusters[cIdx], items);
          centroids[bestTargetCluster] = computeNormalizedCentroid(
            refinedClusters[bestTargetCluster],
            items
          );
          movedAny = true;
        }
      }
    }

    refinedClusters = refinedClusters.filter((members) => members.length >= 2);
    if (!movedAny) break;
  }

  // Pass 2: Iterative outlier pruning to guarantee both centroid & mutual peer coherence
  refinedClusters = refinedClusters
    .map((members) => {
      const current = [...members];
      while (current.length >= 2) {
        let worstPos = -1;
        let worstCentroidSim = Infinity;
        let worstAvgPeerSim = Infinity;

        for (let pos = 0; pos < current.length; pos++) {
          const idx = current[pos];
          let sumPeerSim = 0;
          let minPeerSim = Infinity;
          for (const otherIdx of current) {
            if (otherIdx === idx) continue;
            const s = simMatrix[idx][otherIdx];
            sumPeerSim += s;
            if (s < minPeerSim) minPeerSim = s;
          }
          const avgPeerSim = sumPeerSim / (current.length - 1);
          const looCentroid = computeNormalizedCentroid(current, items, idx);
          const centroidSim = dotProduct(items[idx].vec, looCentroid);

          const failsAvg = 1 - avgPeerSim > threshold + 1e-9;
          const failsMinPeer = 1 - minPeerSim > maxPairwiseDist + 1e-9;
          const failsCentroid = centroidSim < minCentroidSim - 1e-9;

          if (failsAvg || failsMinPeer || failsCentroid) {
            if (
              centroidSim < worstCentroidSim - 1e-12 ||
              (Math.abs(centroidSim - worstCentroidSim) <= 1e-12 && avgPeerSim < worstAvgPeerSim)
            ) {
              worstCentroidSim = centroidSim;
              worstAvgPeerSim = avgPeerSim;
              worstPos = pos;
            }
          }
        }

        if (worstPos === -1) break;
        current.splice(worstPos, 1);
      }
      return current;
    })
    .filter((members) => members.length >= 2);

  interface PendingCluster {
    medoidArticle: Article;
    memberArticles: Article[];
    maxPublishedAt: number;
  }

  const pendingClusters: PendingCluster[] = [];
  const clusteredIndices = new Set<number>();

  for (const memberIndices of refinedClusters) {
    const k = memberIndices.length;
    const clusterCentroid = computeNormalizedCentroid(memberIndices, items);

    // Select medoid: highest average similarity to other cluster members
    let medoidIdx = memberIndices[0];
    let bestAvgSim = -Infinity;
    const avgPeerSimByIdx = new Map<number, number>();
    const relevanceByIdx = new Map<number, number>();

    for (const candidateIdx of memberIndices) {
      let sumSim = 0;
      for (const otherIdx of memberIndices) {
        if (otherIdx === candidateIdx) continue;
        sumSim += simMatrix[candidateIdx][otherIdx];
      }
      const avgSim = sumSim / (k - 1);
      avgPeerSimByIdx.set(candidateIdx, avgSim);
      const centroidSim = dotProduct(items[candidateIdx].vec, clusterCentroid);
      relevanceByIdx.set(candidateIdx, 0.6 * centroidSim + 0.4 * avgSim);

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

    // Order members by relevance to the cluster (centroid + peer coherence), then recency
    const sortedMembers = [...memberIndices].sort((aIdx, bIdx) => {
      const relA = relevanceByIdx.get(aIdx) ?? 0;
      const relB = relevanceByIdx.get(bIdx) ?? 0;
      if (Math.abs(relB - relA) > 1e-6) {
        return relB - relA;
      }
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
