package db_test

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"github.com/mounil/rss-reader/server/internal/db"
)

func openTestStore(t *testing.T) *db.Store {
	t.Helper()
	ctx := context.Background()
	store, err := db.Open(ctx, filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("open test db: %v", err)
	}
	t.Cleanup(func() {
		_ = store.Close()
	})
	return store
}

func TestOpenWALAndSchema(t *testing.T) {
	store := openTestStore(t)
	ctx := context.Background()

	var journalMode string
	if err := store.DB().QueryRowContext(ctx, `PRAGMA journal_mode;`).Scan(&journalMode); err != nil {
		t.Fatalf("query journal_mode: %v", err)
	}
	if journalMode != "wal" {
		t.Fatalf("expected WAL journal_mode, got %q", journalMode)
	}

	var foreignKeys int
	if err := store.DB().QueryRowContext(ctx, `PRAGMA foreign_keys;`).Scan(&foreignKeys); err != nil {
		t.Fatalf("query foreign_keys: %v", err)
	}
	if foreignKeys != 1 {
		t.Fatalf("expected foreign_keys=1, got %d", foreignKeys)
	}
}

func TestFeedsArticlesCascadeAndPagination(t *testing.T) {
	store := openTestStore(t)
	ctx := context.Background()

	feed := db.Feed{
		ID:           "feed0001",
		URL:          "https://example.com/rss.xml",
		Title:        "Example Feed",
		SiteURL:      "https://example.com",
		ETag:         `"v1"`,
		LastModified: "Mon, 01 Jan 2026 00:00:00 GMT",
		LastPolledAt: 1000,
		CreatedAt:    1000,
	}

	articles := []db.ArticleInsert{
		{
			ID:          "art1",
			FeedID:      feed.ID,
			GUID:        "guid-1",
			URL:         "https://example.com/1",
			Title:       "First",
			Author:      "Alice",
			Summary:     "Summary 1",
			ContentHTML: "<p>First</p>",
			PublishedAt: 100,
			FetchedAt:   1001,
		},
		{
			ID:          "art2",
			FeedID:      feed.ID,
			GUID:        "guid-2",
			URL:         "https://example.com/2",
			Title:       "Second",
			Summary:     "Summary 2",
			ContentHTML: "<p>Second</p>",
			PublishedAt: 200,
			FetchedAt:   1002,
		},
		{
			ID:          "art3",
			FeedID:      feed.ID,
			GUID:        "guid-3",
			URL:         "https://example.com/3",
			Title:       "Third",
			Summary:     "Summary 3",
			ContentHTML: "<p>Third</p>",
			PublishedAt: 300,
			FetchedAt:   1003,
		},
	}

	inserted, err := store.CreateFeedWithArticles(ctx, feed, articles)
	if err != nil {
		t.Fatalf("create feed: %v", err)
	}
	if inserted != 3 {
		t.Fatalf("expected 3 inserted articles, got %d", inserted)
	}

	// Duplicate GUIDs should be ignored cleanly.
	dupInserted, err := store.SavePollResult(ctx, feed.ID, `"v2"`, feed.LastModified, 2000, articles[:2])
	if err != nil {
		t.Fatalf("save poll result: %v", err)
	}
	if dupInserted != 0 {
		t.Fatalf("expected 0 duplicate inserts, got %d", dupInserted)
	}

	updatedFeed, err := store.GetFeedByID(ctx, feed.ID)
	if err != nil {
		t.Fatalf("get feed: %v", err)
	}
	if updatedFeed.ETag != `"v2"` || updatedFeed.LastPolledAt != 2000 {
		t.Fatalf("unexpected feed poll state: %+v", updatedFeed)
	}

	page1, err := store.ListArticlesSince(ctx, 0, 2)
	if err != nil {
		t.Fatalf("list articles page 1: %v", err)
	}
	if len(page1) != 2 || page1[0].ID != "art1" || page1[1].ID != "art2" {
		t.Fatalf("unexpected page 1: %+v", page1)
	}

	page2, err := store.ListArticlesSince(ctx, page1[len(page1)-1].FetchedAt, 2)
	if err != nil {
		t.Fatalf("list articles page 2: %v", err)
	}
	if len(page2) != 1 || page2[0].ID != "art3" {
		t.Fatalf("unexpected page 2: %+v", page2)
	}

	deleted, err := store.DeleteFeed(ctx, feed.ID)
	if err != nil {
		t.Fatalf("delete feed: %v", err)
	}
	if !deleted {
		t.Fatalf("expected feed to be deleted")
	}

	remaining, err := store.ListArticlesSince(ctx, 0, 10)
	if err != nil {
		t.Fatalf("list remaining articles: %v", err)
	}
	if len(remaining) != 0 {
		t.Fatalf("expected cascading delete of articles, got %d", len(remaining))
	}
}

func TestPruneOldArticlesPreservesSaved(t *testing.T) {
	store := openTestStore(t)
	ctx := context.Background()

	now := time.Now()
	oldTs := now.Add(-100 * 24 * time.Hour).UnixMilli()
	recentTs := now.Add(-10 * 24 * time.Hour).UnixMilli()
	cutoff := now.Add(-90 * 24 * time.Hour).UnixMilli()

	feed := db.Feed{
		ID:        "feed0002",
		URL:       "https://example.com/feed.xml",
		Title:     "Prune Test",
		CreatedAt: oldTs,
	}
	_, err := store.CreateFeedWithArticles(ctx, feed, []db.ArticleInsert{
		{ID: "old-unsaved", FeedID: feed.ID, GUID: "1", URL: "https://example.com/1", Title: "Old Unsaved", ContentHTML: "<p>1</p>", PublishedAt: oldTs, FetchedAt: oldTs},
		{ID: "old-saved", FeedID: feed.ID, GUID: "2", URL: "https://example.com/2", Title: "Old Saved", ContentHTML: "<p>2</p>", PublishedAt: oldTs, FetchedAt: oldTs + 1},
		{ID: "recent", FeedID: feed.ID, GUID: "3", URL: "https://example.com/3", Title: "Recent", ContentHTML: "<p>3</p>", PublishedAt: recentTs, FetchedAt: recentTs},
	})
	if err != nil {
		t.Fatalf("create feed: %v", err)
	}

	_, err = store.DB().ExecContext(ctx, `
		INSERT INTO article_states (article_id, feed_id, read_percentage, is_saved, is_archived, is_not_interested, updated_at)
		VALUES ('old-saved', ?, 100, 1, 0, 0, ?)
	`, feed.ID, recentTs)
	if err != nil {
		t.Fatalf("insert article state: %v", err)
	}

	pruned, err := store.PruneOldArticles(ctx, cutoff)
	if err != nil {
		t.Fatalf("prune: %v", err)
	}
	if pruned != 1 {
		t.Fatalf("expected 1 pruned article, got %d", pruned)
	}

	remaining, err := store.ListArticlesSince(ctx, 0, 10)
	if err != nil {
		t.Fatalf("list articles: %v", err)
	}
	if len(remaining) != 2 || remaining[0].ID != "old-saved" || remaining[1].ID != "recent" {
		t.Fatalf("unexpected remaining articles after prune: %+v", remaining)
	}
}
