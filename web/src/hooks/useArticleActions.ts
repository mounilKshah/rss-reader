import { useCallback } from 'react';
import { ArticleState, db, RssDatabase } from '../db/schema';

type StateFlag = 'isSaved' | 'isArchived' | 'isNotInterested';

export interface ArticleTarget {
  id: string;
  feedId: string;
}

async function mutateArticleState(
  database: RssDatabase,
  article: ArticleTarget,
  updater: (current: ArticleState) => Partial<ArticleState>
): Promise<ArticleState> {
  const now = Date.now();
  return database.transaction('rw', database.articleStates, async () => {
    const existing = await database.articleStates.get(article.id);
    const base: ArticleState = existing ?? {
      articleId: article.id,
      feedId: article.feedId,
      readPercentage: 0,
      isSaved: false,
      isArchived: false,
      isNotInterested: false,
      updatedAt: now,
      syncPending: 1,
    };

    const patch = updater(base);
    const next: ArticleState = {
      ...base,
      ...patch,
      updatedAt: now,
      syncPending: 1,
    };

    if (existing) {
      await database.articleStates.update(article.id, {
        ...patch,
        updatedAt: now,
        syncPending: 1,
      });
    } else {
      await database.articleStates.put(next);
    }

    return next;
  });
}

export function useArticleActions(database: RssDatabase = db) {
  const toggleFlag = useCallback(
    async (article: ArticleTarget, flag: StateFlag): Promise<ArticleState> => {
      return mutateArticleState(database, article, (current) => {
        const nextVal = !current[flag];
        const patch: Partial<ArticleState> = { [flag]: nextVal };

        // Mutually clear opposing inbox-hiding state if user explicitly saves an archived/dismissed item?
        // Keep flags independent per spec: Saved shows isSaved===true regardless of read/archive.
        return patch;
      });
    },
    [database]
  );

  const toggleSave = useCallback(
    (article: ArticleTarget) => toggleFlag(article, 'isSaved'),
    [toggleFlag]
  );

  const toggleArchive = useCallback(
    (article: ArticleTarget) => toggleFlag(article, 'isArchived'),
    [toggleFlag]
  );

  const toggleNotInterested = useCallback(
    (article: ArticleTarget) => toggleFlag(article, 'isNotInterested'),
    [toggleFlag]
  );

  const markRead = useCallback(
    (article: ArticleTarget, readPercentage = 100) =>
      mutateArticleState(database, article, (current) => ({
        readPercentage: Math.max(current.readPercentage, readPercentage),
      })),
    [database]
  );

  return {
    toggleSave,
    toggleArchive,
    toggleNotInterested,
    markRead,
  };
}
