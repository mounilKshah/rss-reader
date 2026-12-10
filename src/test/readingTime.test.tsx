import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ArticleList } from '../components/ArticleList';
import { ReaderView } from '../components/ReaderView';
import { useRssStore } from '../store/useRssStore';
import type { Article, FeedItem, ReadingState } from '../types/rss';
import {
  countWords,
  estimateReadMinutes,
  estimateRemainingMinutes,
  getArticleReadMinutes,
  getArticleRemainingMinutes,
  getArticleWordCount,
  wordsToReadMinutes,
} from '../utils/format';

function makeState(itemId: string, readPercentage: number): ReadingState {
  return {
    itemId,
    articleId: itemId,
    itemType: 'article',
    feedId: 'f1',
    readPercentage,
    isSaved: false,
    isArchived: false,
    isNotInterested: false,
    updatedAt: 1000,
    isSavedTs: 0,
    isArchivedTs: 0,
    isNotInterestedTs: 0,
  };
}

function makeFeedItem(article: Article, readPercentage = 0): FeedItem {
  return {
    type: 'article',
    id: article.id,
    article,
    state: readPercentage > 0 ? makeState(article.id, readPercentage) : undefined,
    feedTitle: 'Systems Weekly',
    sortTs: article.publishedAt,
  };
}

describe('Reading Time & Time Remaining', () => {
  beforeEach(() => {
    localStorage.clear();
    useRssStore.getState().reset();
  });

  describe('format utilities', () => {
    it('counts words accurately across HTML block boundaries and ignores script/style tags', () => {
      const html =
        '<style>.a{color:red}</style><p>One</p><p>Two&nbsp;three</p><script>console.log("ignored")</script><ul><li>Four</li><li>Five</li></ul>';
      expect(countWords(html)).toBe(5);
      expect(countWords('')).toBe(0);
      expect(countWords('   ')).toBe(0);
    });

    it('computes total and remaining minutes using 220 WPM with sensible bounds', () => {
      expect(wordsToReadMinutes(2640)).toBe(12);
      expect(wordsToReadMinutes(0)).toBe(1);
      expect(wordsToReadMinutes(50)).toBe(1);
      expect(estimateReadMinutes('word '.repeat(2640))).toBe(12);

      // 2640 words = 12 min read; at 67% read -> 33% left = 3.96 min -> 4 min left
      expect(estimateRemainingMinutes(2640, 67)).toBe(4);
      expect(estimateRemainingMinutes(2640, 0)).toBe(12);
      expect(estimateRemainingMinutes(2640, 100)).toBe(0);
      // Partially read very short article clamps to at least 1 min left
      expect(estimateRemainingMinutes(100, 80)).toBe(1);
      // Never exceeds total read minutes
      expect(estimateRemainingMinutes(2640, 1)).toBe(12);
    });

    it('prefers persisted wordCount and falls back to contentHtml/summary for legacy articles', () => {
      const persisted: Article = {
        id: 'a1',
        feedId: 'f1',
        guid: 'g1',
        url: 'https://example.com/1',
        title: 'Persisted Word Count',
        summary: 'Short summary',
        contentHtml: '<p>Short body</p>',
        wordCount: 2640,
        publishedAt: 1000,
        fetchedAt: 1000,
      };
      expect(getArticleWordCount(persisted)).toBe(2640);
      expect(getArticleReadMinutes(persisted)).toBe(12);
      expect(getArticleRemainingMinutes(persisted, 67)).toBe(4);

      const legacy: Article = {
        id: 'a2',
        feedId: 'f1',
        guid: 'g2',
        url: 'https://example.com/2',
        title: 'Legacy Article',
        summary: 'Summary',
        contentHtml: `<p>${'token '.repeat(1100)}</p>`,
        publishedAt: 1000,
        fetchedAt: 1000,
      };
      expect(getArticleWordCount(legacy)).toBe(1100);
      expect(getArticleReadMinutes(legacy)).toBe(5);
      expect(getArticleRemainingMinutes(legacy, 60)).toBe(2);
    });
  });

  describe('ArticleList & ReaderView rendering', () => {
    const deepDiveArticle: Article = {
      id: 'deep-dive',
      feedId: 'f1',
      guid: 'deep-dive',
      url: 'https://example.com/deep-dive',
      title: 'Deep Dive Into Storage Engines',
      summary: 'A deep dive article.',
      contentHtml: '<p>Short placeholder body in store</p>',
      wordCount: 2640, // 12 min read
      publishedAt: 1_700_000_000_000,
      fetchedAt: 1_700_000_000_000,
    };

    const quickPostArticle: Article = {
      id: 'quick-post',
      feedId: 'f1',
      guid: 'quick-post',
      url: 'https://example.com/quick-post',
      title: 'Quick Release Note',
      summary: 'Quick summary.',
      contentHtml: `<p>${'release '.repeat(440)}</p>`, // Legacy without wordCount -> 2 min read
      publishedAt: 1_700_000_000_000,
      fetchedAt: 1_700_000_000_000,
    };

    it('shows "12 min read" on Inbox cards without showing "min left"', () => {
      const items: FeedItem[] = [
        makeFeedItem(deepDiveArticle, 67),
        makeFeedItem(quickPostArticle, 0),
      ];

      render(
        <ArticleList
          view="inbox"
          items={items}
          feedsCount={1}
          clusters={null}
          inboxMode="chronological"
          onChangeInboxMode={vi.fn()}
          onSelectItem={vi.fn()}
          onToggleSave={vi.fn()}
          onToggleArchive={vi.fn()}
          onToggleNotInterested={vi.fn()}
          onOpenFeeds={vi.fn()}
        />
      );

      expect(screen.getByText('12 min read')).toBeInTheDocument();
      expect(screen.getByText('2 min read')).toBeInTheDocument();
      expect(screen.getByText('67%')).toBeInTheDocument();
      expect(screen.queryByText(/min left/)).not.toBeInTheDocument();
    });

    it('shows "4 min left" alongside "12 min read" and progress percentage in the In Progress queue', () => {
      const items: FeedItem[] = [
        makeFeedItem(deepDiveArticle, 67),
        makeFeedItem(quickPostArticle, 50),
      ];

      render(
        <ArticleList
          view="in_progress"
          items={items}
          feedsCount={1}
          clusters={null}
          inboxMode="chronological"
          onChangeInboxMode={vi.fn()}
          onSelectItem={vi.fn()}
          onToggleSave={vi.fn()}
          onToggleArchive={vi.fn()}
          onToggleNotInterested={vi.fn()}
          onOpenFeeds={vi.fn()}
        />
      );

      expect(screen.getByText('12 min read')).toBeInTheDocument();
      expect(screen.getByText('4 min left')).toBeInTheDocument();
      expect(screen.getByText('67%')).toBeInTheDocument();

      expect(screen.getByText('2 min read')).toBeInTheDocument();
      expect(screen.getByText('1 min left')).toBeInTheDocument();
      expect(screen.getByText('50%')).toBeInTheDocument();
    });

    it('displays reading time and remaining time in ReaderView using persisted wordCount', () => {
      useRssStore.getState().setArticles([deepDiveArticle]);
      useRssStore.getState().setArticleStates({
        [deepDiveArticle.id]: makeState(deepDiveArticle.id, 67),
      });

      const onBack = vi.fn();
      render(
        <ReaderView
          article={deepDiveArticle}
          feedTitle="Systems Weekly"
          isDark={false}
          onToggleTheme={vi.fn()}
          onBack={onBack}
          onToggleSave={vi.fn()}
          onToggleArchive={vi.fn()}
          onToggleNotInterested={vi.fn()}
        />
      );

      expect(screen.getByText('12 min read')).toBeInTheDocument();
      expect(screen.getByText('4 min left')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: /Back/ }));
      expect(onBack).toHaveBeenCalledTimes(1);
    });
  });
});
