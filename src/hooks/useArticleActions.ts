import { useCallback } from 'react';
import { getPlatformAdapter } from '../platform';
import type { PlatformAdapter } from '../platform/adapter';
import { appendStateEvent } from '../services/stateManager';
import { useRssStore } from '../store/useRssStore';
import type { Article, FeedItem, ItemType, PdfDocument } from '../types/rss';

export type ActionableItem = Article | PdfDocument | FeedItem;

interface ResolvedTarget {
  itemId: string;
  itemType: ItemType;
  feedId: string;
}

function resolveActionTarget(item: ActionableItem): ResolvedTarget {
  if ('type' in item) {
    if (item.type === 'pdf') {
      return { itemId: item.pdf.id, itemType: 'pdf', feedId: 'pdf' };
    }
    return { itemId: item.article.id, itemType: 'article', feedId: item.article.feedId };
  }
  if ('filePath' in item) {
    return { itemId: item.id, itemType: 'pdf', feedId: 'pdf' };
  }
  return { itemId: item.id, itemType: 'article', feedId: item.feedId };
}

export function useArticleActions(adapter?: PlatformAdapter) {
  const toggleBooleanFlag = useCallback(
    async (
      item: ActionableItem,
      field: 'isSaved' | 'isArchived' | 'isNotInterested'
    ) => {
      const activeAdapter = adapter ?? getPlatformAdapter();
      const target = resolveActionTarget(item);
      const current = useRssStore.getState().articleStates[target.itemId];
      const nextValue = !(current?.[field] ?? false);

      await appendStateEvent(activeAdapter, {
        itemId: target.itemId,
        itemType: target.itemType,
        ...(target.itemType === 'article' ? { articleId: target.itemId } : {}),
        feedId: target.feedId,
        [field]: nextValue,
        ts: Date.now(),
      });
    },
    [adapter]
  );

  const toggleSave = useCallback(
    (item: ActionableItem) => toggleBooleanFlag(item, 'isSaved'),
    [toggleBooleanFlag]
  );

  const toggleArchive = useCallback(
    (item: ActionableItem) => toggleBooleanFlag(item, 'isArchived'),
    [toggleBooleanFlag]
  );

  const toggleNotInterested = useCallback(
    (item: ActionableItem) => toggleBooleanFlag(item, 'isNotInterested'),
    [toggleBooleanFlag]
  );

  const resetProgress = useCallback(
    async (item: ActionableItem) => {
      const activeAdapter = adapter ?? getPlatformAdapter();
      const target = resolveActionTarget(item);
      const current = useRssStore.getState().articleStates[target.itemId];
      const resetTs = Math.max(
        Date.now(),
        (current?.readPercentageTs ?? 0) + 1,
        (current?.progressResetTs ?? 0) + 1
      );

      await appendStateEvent(activeAdapter, {
        itemId: target.itemId,
        itemType: target.itemType,
        ...(target.itemType === 'article' ? { articleId: target.itemId } : {}),
        feedId: target.feedId,
        readPercentage: 0,
        readPercentageTs: resetTs,
        progressResetTs: resetTs,
        ts: resetTs,
      });
    },
    [adapter]
  );

  return {
    toggleSave,
    toggleArchive,
    toggleNotInterested,
    resetProgress,
  };
}
