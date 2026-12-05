package db

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
)

// ErrNotFound is returned when a requested record does not exist.
var ErrNotFound = errors.New("not found")

// ListFeeds returns all subscribed feeds ordered by creation time descending.
func (s *Store) ListFeeds(ctx context.Context) ([]Feed, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT id, url, title, COALESCE(site_url, ''), COALESCE(etag, ''), COALESCE(last_modified, ''), last_polled_at, created_at
		FROM feeds
		ORDER BY created_at DESC, title ASC
	`)
	if err != nil {
		return nil, fmt.Errorf("list feeds: %w", err)
	}
	defer rows.Close()

	feeds := make([]Feed, 0)
	for rows.Next() {
		var f Feed
		if err := rows.Scan(&f.ID, &f.URL, &f.Title, &f.SiteURL, &f.ETag, &f.LastModified, &f.LastPolledAt, &f.CreatedAt); err != nil {
			return nil, fmt.Errorf("scan feed: %w", err)
		}
		feeds = append(feeds, f)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate feeds: %w", err)
	}
	return feeds, nil
}

// GetFeedByID returns a feed by its ID or ErrNotFound.
func (s *Store) GetFeedByID(ctx context.Context, id string) (*Feed, error) {
	return s.getFeedBy(ctx, "id = ?", id)
}

// GetFeedByURL returns a feed by its normalized URL or ErrNotFound.
func (s *Store) GetFeedByURL(ctx context.Context, feedURL string) (*Feed, error) {
	return s.getFeedBy(ctx, "url = ?", feedURL)
}

func (s *Store) getFeedBy(ctx context.Context, where string, arg any) (*Feed, error) {
	var f Feed
	err := s.db.QueryRowContext(ctx, `
		SELECT id, url, title, COALESCE(site_url, ''), COALESCE(etag, ''), COALESCE(last_modified, ''), last_polled_at, created_at
		FROM feeds
		WHERE `+where+`
	`, arg).Scan(&f.ID, &f.URL, &f.Title, &f.SiteURL, &f.ETag, &f.LastModified, &f.LastPolledAt, &f.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("get feed: %w", err)
	}
	return &f, nil
}

// CreateFeedWithArticles inserts a feed and its initial articles atomically.
func (s *Store) CreateFeedWithArticles(ctx context.Context, feed Feed, articles []ArticleInsert) (int, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, fmt.Errorf("begin tx: %w", err)
	}
	defer func() {
		_ = tx.Rollback()
	}()

	_, err = tx.ExecContext(ctx, `
		INSERT INTO feeds (id, url, title, site_url, etag, last_modified, last_polled_at, created_at)
		VALUES (?, ?, ?, NULLIF(?, ''), NULLIF(?, ''), NULLIF(?, ''), ?, ?)
	`, feed.ID, feed.URL, feed.Title, feed.SiteURL, feed.ETag, feed.LastModified, feed.LastPolledAt, feed.CreatedAt)
	if err != nil {
		return 0, fmt.Errorf("insert feed: %w", err)
	}

	inserted, err := insertArticlesTx(ctx, tx, articles)
	if err != nil {
		return 0, err
	}

	if err := tx.Commit(); err != nil {
		return 0, fmt.Errorf("commit create feed: %w", err)
	}
	return inserted, nil
}

// DeleteFeed removes a feed by ID; cascading deletes remove its articles and states.
func (s *Store) DeleteFeed(ctx context.Context, id string) (bool, error) {
	res, err := s.db.ExecContext(ctx, `DELETE FROM feeds WHERE id = ?`, id)
	if err != nil {
		return false, fmt.Errorf("delete feed: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, fmt.Errorf("delete feed rows affected: %w", err)
	}
	return n > 0, nil
}

// SavePollResult updates a feed's HTTP conditional headers/timestamp and inserts any new articles.
func (s *Store) SavePollResult(ctx context.Context, feedID, etag, lastModified string, lastPolledAt int64, articles []ArticleInsert) (int, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, fmt.Errorf("begin tx: %w", err)
	}
	defer func() {
		_ = tx.Rollback()
	}()

	_, err = tx.ExecContext(ctx, `
		UPDATE feeds
		SET etag = NULLIF(?, ''),
		    last_modified = NULLIF(?, ''),
		    last_polled_at = ?
		WHERE id = ?
	`, etag, lastModified, lastPolledAt, feedID)
	if err != nil {
		return 0, fmt.Errorf("update feed poll state: %w", err)
	}

	inserted, err := insertArticlesTx(ctx, tx, articles)
	if err != nil {
		return 0, err
	}

	if err := tx.Commit(); err != nil {
		return 0, fmt.Errorf("commit poll result: %w", err)
	}
	return inserted, nil
}

func insertArticlesTx(ctx context.Context, tx *sql.Tx, articles []ArticleInsert) (int, error) {
	if len(articles) == 0 {
		return 0, nil
	}

	stmt, err := tx.PrepareContext(ctx, `
		INSERT INTO articles (id, feed_id, guid, url, title, author, summary, content_html, published_at, fetched_at)
		VALUES (?, ?, ?, ?, ?, NULLIF(?, ''), ?, ?, ?, ?)
		ON CONFLICT(feed_id, guid) DO NOTHING
	`)
	if err != nil {
		return 0, fmt.Errorf("prepare insert articles: %w", err)
	}
	defer stmt.Close()

	inserted := 0
	for _, a := range articles {
		res, err := stmt.ExecContext(ctx,
			a.ID, a.FeedID, a.GUID, a.URL, a.Title,
			a.Author, a.Summary, a.ContentHTML, a.PublishedAt, a.FetchedAt,
		)
		if err != nil {
			return 0, fmt.Errorf("insert article %q: %w", a.ID, err)
		}
		n, err := res.RowsAffected()
		if err != nil {
			return 0, fmt.Errorf("article rows affected: %w", err)
		}
		inserted += int(n)
	}
	return inserted, nil
}

// ListArticlesSince returns articles with fetched_at > since ordered ascending by fetched_at
// so clients can incrementally paginate with since = max(fetchedAt).
func (s *Store) ListArticlesSince(ctx context.Context, since int64, limit int) ([]Article, error) {
	if limit <= 0 {
		limit = 100
	}
	if limit > 500 {
		limit = 500
	}

	rows, err := s.db.QueryContext(ctx, `
		SELECT id, feed_id, url, title, COALESCE(author, ''), COALESCE(summary, ''), content_html, published_at, fetched_at, cluster_id
		FROM articles
		WHERE fetched_at > ?
		ORDER BY fetched_at ASC, published_at DESC
		LIMIT ?
	`, since, limit)
	if err != nil {
		return nil, fmt.Errorf("list articles since %d: %w", since, err)
	}
	defer rows.Close()

	articles := make([]Article, 0)
	for rows.Next() {
		var a Article
		var clusterID sql.NullString
		if err := rows.Scan(
			&a.ID, &a.FeedID, &a.URL, &a.Title, &a.Author,
			&a.Summary, &a.ContentHTML, &a.PublishedAt, &a.FetchedAt, &clusterID,
		); err != nil {
			return nil, fmt.Errorf("scan article: %w", err)
		}
		if clusterID.Valid {
			val := clusterID.String
			a.ClusterID = &val
		}
		articles = append(articles, a)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate articles: %w", err)
	}
	return articles, nil
}

// PruneOldArticles deletes articles older than cutoffEpochMs unless saved.
func (s *Store) PruneOldArticles(ctx context.Context, cutoffEpochMs int64) (int64, error) {
	res, err := s.db.ExecContext(ctx, `
		DELETE FROM articles
		WHERE published_at < ?
		  AND NOT EXISTS (
		      SELECT 1 FROM article_states s
		      WHERE s.article_id = articles.id AND s.is_saved = 1
		  )
	`, cutoffEpochMs)
	if err != nil {
		return 0, fmt.Errorf("prune old articles: %w", err)
	}
	return res.RowsAffected()
}
