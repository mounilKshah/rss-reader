import type { Article, Feed } from '../db/schema';

const STORAGE_BASE_URL_KEY = 'rss_api_base_url';
const STORAGE_TOKEN_KEY = 'rss_api_token';

export interface ApiConfig {
  baseUrl: string;
  token: string;
}

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

export function getApiConfig(): ApiConfig {
  const envBaseUrl =
    typeof import.meta !== 'undefined' && import.meta.env?.VITE_API_BASE_URL !== undefined
      ? String(import.meta.env.VITE_API_BASE_URL)
      : 'http://localhost:8080';
  const envToken =
    typeof import.meta !== 'undefined' && import.meta.env?.VITE_API_TOKEN !== undefined
      ? String(import.meta.env.VITE_API_TOKEN)
      : '';

  const storedUrl =
    typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_BASE_URL_KEY) : null;
  const storedToken =
    typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_TOKEN_KEY) : null;

  return {
    baseUrl: normalizeBaseUrl(storedUrl !== null ? storedUrl : envBaseUrl),
    token: (storedToken !== null ? storedToken : envToken).trim(),
  };
}

export function saveApiConfig(config: ApiConfig): void {
  if (typeof localStorage === 'undefined') return;
  localStorage.setItem(STORAGE_BASE_URL_KEY, normalizeBaseUrl(config.baseUrl));
  localStorage.setItem(STORAGE_TOKEN_KEY, config.token.trim());
}

export function hasApiToken(): boolean {
  return getApiConfig().token.length > 0;
}

async function request<T>(
  path: string,
  options: RequestInit & { requireAuth?: boolean } = {}
): Promise<T> {
  const { requireAuth = true, headers, ...rest } = options;
  const { baseUrl, token } = getApiConfig();

  if (requireAuth && !token) {
    throw new ApiError(401, 'API token is not configured');
  }

  const reqHeaders = new Headers(headers);
  if (requireAuth) {
    reqHeaders.set('Authorization', `Bearer ${token}`);
  }
  if (rest.body && !reqHeaders.has('Content-Type')) {
    reqHeaders.set('Content-Type', 'application/json');
  }

  const url = `${baseUrl}${path}`;
  const res = await fetch(url, {
    ...rest,
    headers: reqHeaders,
  });

  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    try {
      const data = (await res.json()) as { error?: string };
      if (data?.error) {
        message = data.error;
      }
    } catch {
      // Ignore non-JSON error body
    }
    throw new ApiError(res.status, message);
  }

  if (res.status === 204) {
    return undefined as T;
  }

  return (await res.json()) as T;
}

export const apiClient = {
  healthCheck(): Promise<{ status: string }> {
    return request<{ status: string }>('/healthz', { requireAuth: false });
  },

  listFeeds(): Promise<Feed[]> {
    return request<Feed[]>('/api/feeds');
  },

  subscribeFeed(url: string): Promise<Feed> {
    return request<Feed>('/api/feeds', {
      method: 'POST',
      body: JSON.stringify({ url }),
    });
  },

  deleteFeed(id: string): Promise<void> {
    return request<void>(`/api/feeds/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  refreshFeeds(): Promise<{ status: string; started: boolean }> {
    return request<{ status: string; started: boolean }>('/api/feeds/refresh', {
      method: 'POST',
    });
  },

  listArticlesSince(since = 0, limit = 100): Promise<Article[]> {
    const params = new URLSearchParams({
      since: String(Math.max(0, Math.floor(since))),
      limit: String(limit),
    });
    return request<Article[]>(`/api/articles?${params.toString()}`);
  },
};
