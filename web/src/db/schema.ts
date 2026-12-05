import Dexie, { Table } from 'dexie';

export interface Feed {
  id: string;
  url: string;
  title: string;
  siteUrl?: string;
  lastPolledAt: number;
  createdAt?: number;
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
  fetchedAt?: number;
  clusterId?: string | null;
}

export interface ArticleState {
  articleId: string;
  feedId: string;
  readPercentage: number; // 0-100
  isSaved: boolean;
  isArchived: boolean;
  isNotInterested: boolean;
  updatedAt: number; // Epoch ms
  syncPending: 0 | 1; // 1 = dirty local write waiting for POST /api/sync
}

export interface Cluster {
  id: string;
  label: string;
  articleCount: number;
  updatedAt: number;
}

export interface SyncMeta {
  key: 'sync_cursor' | 'article_cursor';
  lastSyncAt: number; // Epoch ms cursor
}

export class RssDatabase extends Dexie {
  feeds!: Table<Feed, string>;
  articles!: Table<Article, string>;
  articleStates!: Table<ArticleState, string>;
  clusters!: Table<Cluster, string>;
  syncMeta!: Table<SyncMeta, string>;

  constructor(name = 'PersonalRssDb') {
    super(name);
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
