import type { BlogIndexEntry, WeeklyBlogLink } from '../types/blogs';
import type { DigestItem } from '../types/digest';
import type {
  DiscoverSourceFilter,
  RecBucket,
  RecommendationItem,
  RecommendationsManifest,
  RecSourceGroup,
} from '../types/recommendations';
import type { ArticleState } from '../types/rss';

export const MIX_SIZE = 13;
export const DEFAULT_SOURCE_TARGETS: Record<RecSourceGroup, number> = {
  '2iim': 3,
  tdd: 10,
};
export const IMPRESSION_STORAGE_PREFIX = 'rss_rec_imp_';

export const BUCKET_LABELS: Record<RecBucket, string> = {
  core: 'For You',
  adjacent: 'Adjacent',
  explore: 'Try New',
};

const memoryImpressions = new Set<string>();

export function resetImpressionDedupeForTests(): void {
  memoryImpressions.clear();
}

export function getLocalDateStamp(now = Date.now()): string {
  const d = new Date(now);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function shouldLogImpressionToday(itemId: string, deviceId: string, now = Date.now()): boolean {
  const dateStamp = getLocalDateStamp(now);
  const key = `${IMPRESSION_STORAGE_PREFIX}${deviceId}:${dateStamp}:${itemId}`;
  if (memoryImpressions.has(key)) return false;
  if (typeof localStorage !== 'undefined') {
    if (localStorage.getItem(key) === '1') {
      memoryImpressions.add(key);
      return false;
    }
    localStorage.setItem(key, '1');
  }
  memoryImpressions.add(key);
  return true;
}

export function isRecommendationEligible(
  item: RecommendationItem,
  articleStates: Record<string, ArticleState>,
  sourceFilter: DiscoverSourceFilter = 'both'
): boolean {
  if (sourceFilter !== 'both' && item.sourceGroup !== sourceFilter) {
    return false;
  }
  const state = articleStates[item.id];
  if (!state) return true;
  if (state.isNotInterested || state.digestHidden || state.isDeleted) return false;
  if (state.isSaved || state.isArchived) return false;
  if ((state.readPercentage ?? 0) >= 75) return false;
  return true;
}

/**
 * Computes target bucket counts for a mix of size `targetSize` given a
 * familiar ↔ exploratory balance slider in [0, 1].
 * - 0.0 -> strongly familiar (70% core, 25% adjacent, 5% explore)
 * - 0.5 -> default Spotify-style mix (40% core, 35% adjacent, 25% explore)
 * - 1.0 -> strongly exploratory (15% core, 35% adjacent, 50% explore)
 */
export function computeBucketTargets(
  targetSize: number,
  balance: number
): Record<RecBucket, number> {
  const b = Math.max(0, Math.min(1, balance));
  const coreShare = b <= 0.5 ? 0.7 - b * 0.6 : 0.4 - (b - 0.5) * 0.5;
  const exploreShare = b <= 0.5 ? 0.05 + b * 0.4 : 0.25 + (b - 0.5) * 0.5;
  const core = Math.round(targetSize * coreShare);
  const explore = Math.round(targetSize * exploreShare);
  const adjacent = Math.max(0, targetSize - core - explore);
  return { core, adjacent, explore };
}

/**
 * Builds the currently visible Discover mix by filtering `activeMix` against local
 * `articleStates[id]` and immediately promoting eligible backups from `reservePool`
 * while respecting source balance and diversity caps.
 */
export function buildVisibleMix(
  manifest: RecommendationsManifest | null,
  articleStates: Record<string, ArticleState>,
  options: {
    sourceFilter?: DiscoverSourceFilter;
    balance?: number;
    targetSize?: number;
    shuffleSeed?: number;
  } = {}
): RecommendationItem[] {
  if (!manifest) return [];
  const sourceFilter = options.sourceFilter ?? 'both';
  const balance = options.balance ?? 0.5;
  const targetSize = options.targetSize ?? MIX_SIZE;
  const shuffleSeed = options.shuffleSeed ?? 0;

  const eligibleActive = manifest.activeMix.filter((item) =>
    isRecommendationEligible(item, articleStates, sourceFilter)
  );
  const eligibleReserve = manifest.reservePool.filter((item) =>
    isRecommendationEligible(item, articleStates, sourceFilter)
  );

  // Deduplicate keeping activeMix priority when not shuffled
  const seenIds = new Set<string>();
  const combined: RecommendationItem[] = [];
  const primaryList = shuffleSeed > 0 ? [...eligibleReserve, ...eligibleActive] : [...eligibleActive, ...eligibleReserve];

  for (const item of primaryList) {
    if (seenIds.has(item.id)) continue;
    seenIds.add(item.id);
    combined.push(item);
  }

  if (combined.length === 0) return [];

  // Deterministic pseudo-random rotation/jitter when shuffling client-side
  const ordered =
    shuffleSeed > 0
      ? [...combined].sort((a, b) => {
          const ha = hashString(`${shuffleSeed}:${a.id}`);
          const hb = hashString(`${shuffleSeed}:${b.id}`);
          return ha - hb;
        })
      : [...combined].sort((a, b) => {
          const aActive = manifest.activeMix.some((x) => x.id === a.id) ? 0 : 1;
          const bActive = manifest.activeMix.some((x) => x.id === b.id) ? 0 : 1;
          if (aActive !== bActive) return aActive - bActive;
          return b.score - a.score;
        });

  const bucketTargets = computeBucketTargets(targetSize, balance);
  const bucketCounts: Record<RecBucket, number> = { core: 0, adjacent: 0, explore: 0 };
  const sourceCounts: Record<RecSourceGroup, number> = { '2iim': 0, tdd: 0 };
  const domainCounts = new Map<string, number>();
  const clusterCounts = new Map<string, number>();

  const maxPerSource: Record<RecSourceGroup, number> =
    sourceFilter === 'both'
      ? targetSize === MIX_SIZE
        ? DEFAULT_SOURCE_TARGETS
        : {
            '2iim': Math.max(1, Math.round(targetSize * (DEFAULT_SOURCE_TARGETS['2iim'] / MIX_SIZE))),
            tdd: Math.max(1, targetSize - Math.max(1, Math.round(targetSize * (DEFAULT_SOURCE_TARGETS['2iim'] / MIX_SIZE)))),
          }
      : { '2iim': targetSize, tdd: targetSize };
  const maxPerDomain = 2;
  const maxPerCluster = 2;

  const picked: RecommendationItem[] = [];
  const pickedIds = new Set<string>();

  const canAdd = (item: RecommendationItem, strict: boolean): boolean => {
    if (pickedIds.has(item.id)) return false;
    if (strict) {
      if (bucketCounts[item.bucket] >= bucketTargets[item.bucket]) return false;
      if (sourceCounts[item.sourceGroup] >= maxPerSource[item.sourceGroup]) return false;
      if ((domainCounts.get(item.domain) ?? 0) >= maxPerDomain) return false;
      if (
        item.genreOrCluster !== 'Tech Digest' &&
        (clusterCounts.get(item.genreOrCluster) ?? 0) >= maxPerCluster
      ) {
        return false;
      }
    }
    return true;
  };

  const addItem = (item: RecommendationItem): void => {
    picked.push(item);
    pickedIds.add(item.id);
    bucketCounts[item.bucket]++;
    sourceCounts[item.sourceGroup]++;
    domainCounts.set(item.domain, (domainCounts.get(item.domain) ?? 0) + 1);
    if (item.genreOrCluster !== 'Tech Digest') {
      clusterCounts.set(item.genreOrCluster, (clusterCounts.get(item.genreOrCluster) ?? 0) + 1);
    }
  };

  // Pass 1: Respect bucket quotas, source quotas (3 2IIM / 10 TDD), and domain/cluster caps
  for (const item of ordered) {
    if (picked.length >= targetSize) break;
    if (canAdd(item, true)) {
      addItem(item);
    }
  }

  // Pass 2: Relax bucket quota if reserve is thin, still respect source & domain caps
  if (picked.length < targetSize) {
    for (const item of ordered) {
      if (picked.length >= targetSize) break;
      if (pickedIds.has(item.id)) continue;
      if (sourceCounts[item.sourceGroup] >= maxPerSource[item.sourceGroup]) continue;
      if ((domainCounts.get(item.domain) ?? 0) >= maxPerDomain) continue;
      addItem(item);
    }
  }

  // Pass 3: Fill any remaining slots while respecting source quotas
  if (picked.length < targetSize) {
    for (const item of ordered) {
      if (picked.length >= targetSize) break;
      if (pickedIds.has(item.id)) continue;
      if (sourceCounts[item.sourceGroup] >= maxPerSource[item.sourceGroup]) continue;
      addItem(item);
    }
  }

  return picked;
}

export function buildRecommendationMap(
  manifest: RecommendationsManifest | null
): Map<string, RecommendationItem> {
  const map = new Map<string, RecommendationItem>();
  if (!manifest) return map;
  for (const item of manifest.activeMix) {
    map.set(item.id, item);
  }
  for (const item of manifest.reservePool) {
    if (!map.has(item.id)) {
      map.set(item.id, item);
    }
  }
  return map;
}

export function recommendationToDigestItem(item: RecommendationItem): DigestItem {
  return {
    id: item.id,
    title: item.title,
    url: item.url,
    domain: item.domain,
    blurb: item.blurb,
    position: 0,
  };
}

export function recommendationToBlogEntry(
  item: RecommendationItem
): BlogIndexEntry | WeeklyBlogLink {
  if (item.sourceType === '2iim-weekly') {
    return {
      id: item.id,
      title: item.title,
      url: item.url,
      domain: item.domain,
      needsFreedium: Boolean(item.needsFreedium),
      position: 0,
    };
  }
  return {
    id: item.id,
    title: item.title,
    url: item.url,
    domain: item.domain,
    author: item.domain,
    summary: item.blurb ?? '',
    wordCount: item.wordCount ?? 0,
    genre: item.genreOrCluster,
    sourcePostUrl: item.url,
    fetchedViaFreedium: Boolean(item.needsFreedium),
    fetchedAt: 0,
  };
}

function hashString(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function isValidRecommendationsManifest(value: unknown): value is RecommendationsManifest {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<RecommendationsManifest>;
  return (
    typeof candidate.version === 'number' &&
    typeof candidate.generatedAt === 'number' &&
    Array.isArray(candidate.activeMix) &&
    Array.isArray(candidate.reservePool)
  );
}
