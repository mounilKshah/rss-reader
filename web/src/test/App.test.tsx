import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { App } from '../App';
import { db } from '../db/schema';

describe('App views and ReaderView integration', () => {
  beforeEach(async () => {
    await db.feeds.clear();
    await db.articles.clear();
    await db.articleStates.clear();
    await db.syncMeta.clear();
    localStorage.clear();

    await db.feeds.put({
      id: 'feed-1',
      url: 'https://arpitbhayani.me/rss.xml',
      title: 'Arpit Bhayani',
      lastPolledAt: Date.now(),
    });

    await db.articles.bulkPut([
      {
        id: 'art-inbox',
        feedId: 'feed-1',
        url: 'https://arpitbhayani.me/blogs/one',
        title: 'Inbox Essay',
        summary: 'First summary',
        contentHtml: '<p>Full essay content</p><script>alert(1)</script>',
        publishedAt: 2000,
      },
      {
        id: 'art-archived',
        feedId: 'feed-1',
        url: 'https://arpitbhayani.me/blogs/two',
        title: 'Archived Essay',
        summary: 'Archived summary',
        contentHtml: '<p>Archived content</p>',
        publishedAt: 1000,
      },
    ]);

    await db.articleStates.put({
      articleId: 'art-archived',
      feedId: 'feed-1',
      readPercentage: 100,
      isSaved: false,
      isArchived: true,
      isNotInterested: false,
      updatedAt: 1500,
      syncPending: 0,
    });
  });

  afterEach(async () => {
    await db.feeds.clear();
    await db.articles.clear();
    await db.articleStates.clear();
  });

  it('filters Inbox vs Saved vs Archived and renders sanitized ReaderView', async () => {
    render(<App />);

    // Inbox displays non-archived, non-not-interested articles
    expect(await screen.findByText('Inbox Essay')).toBeInTheDocument();
    expect(screen.queryByText('Archived Essay')).not.toBeInTheDocument();

    // Open ReaderView
    fireEvent.click(screen.getByText('Inbox Essay'));
    expect(await screen.findByText('Full essay content')).toBeInTheDocument();
    expect(document.querySelector('script')).toBeNull();

    // Save from floating bottom bar
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(async () => {
      const state = await db.articleStates.get('art-inbox');
      expect(state?.isSaved).toBe(true);
    });

    // Return to list and verify Saved tab
    fireEvent.click(screen.getByRole('button', { name: /Back/i }));
    fireEvent.click(screen.getByRole('button', { name: /Saved\s+1/i }));
    expect(await screen.findByText('Inbox Essay')).toBeInTheDocument();

    // Switch to Archived tab
    fireEvent.click(screen.getByRole('button', { name: /Archived\s+1/i }));
    expect(await screen.findByText('Archived Essay')).toBeInTheDocument();
  });
});
