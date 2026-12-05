package poller

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/go-shiori/go-readability"
	"github.com/mmcdole/gofeed"
	"golang.org/x/net/html"

	"github.com/mounil/rss-reader/server/internal/db"
)

const (
	defaultClientTimeout      = 10 * time.Second
	maxFeedBodyBytes          = 10 << 20 // 10 MiB
	maxArticleBodyBytes       = 5 << 20  // 5 MiB
	shortContentRuneThreshold = 400
	summaryRuneLimit          = 500
	defaultWorkerConcurrency  = 5
	defaultUserAgent          = "PersonalRSSReader/1.0 (+https://localhost)"
)

var (
	// ErrFeedExists indicates the normalized feed URL is already subscribed.
	ErrFeedExists = errors.New("feed already subscribed")
	// ErrFetchFailed indicates the upstream feed could not be fetched or parsed.
	ErrFetchFailed = errors.New("failed to fetch or parse feed")
)

// Poller fetches RSS/Atom feeds, extracts full article content, and persists updates.
type Poller struct {
	store          *db.Store
	client         *http.Client
	maxWorkers     int
	userAgent      string
	onNewArticles  func(ctx context.Context, feedID string, count int)
	refreshMu      sync.Mutex
	refreshRunning bool
	refreshWG      sync.WaitGroup
}

// Option configures a Poller instance.
type Option func(*Poller)

// WithHTTPClient overrides the HTTP client (primarily for unit tests).
func WithHTTPClient(client *http.Client) Option {
	return func(p *Poller) {
		if client != nil {
			p.client = client
		}
	}
}

// WithOnNewArticles registers an async hook called when new articles are persisted.
func WithOnNewArticles(fn func(ctx context.Context, feedID string, count int)) Option {
	return func(p *Poller) {
		p.onNewArticles = fn
	}
}

// New creates a Poller with SSRF-protected HTTP fetching and bounded concurrency.
func New(store *db.Store, opts ...Option) *Poller {
	p := &Poller{
		store:      store,
		client:     NewSSRFProtectedClient(defaultClientTimeout),
		maxWorkers: defaultWorkerConcurrency,
		userAgent:  defaultUserAgent,
	}
	for _, opt := range opts {
		opt(p)
	}
	return p
}

// FeedID returns SHA-256(normalizedURL)[:16] (first 16 hex characters).
func FeedID(normalizedURL string) string {
	return shortHash(normalizedURL)
}

// ArticleID returns SHA-256(feedID + ":" + guidOrURL)[:16] (first 16 hex characters).
func ArticleID(feedID, guidOrURL string) string {
	return shortHash(feedID + ":" + guidOrURL)
}

func shortHash(input string) string {
	sum := sha256.Sum256([]byte(input))
	return hex.EncodeToString(sum[:])[:16]
}

// SubscribeAndFetch validates rawURL, fetches and parses the feed immediately,
// persists the feed and initial articles, and returns the created Feed.
func (p *Poller) SubscribeAndFetch(ctx context.Context, rawURL string) (db.Feed, int, error) {
	parsedURL, normalizedURL, err := NormalizeFeedURL(rawURL)
	if err != nil {
		return db.Feed{}, 0, err
	}

	if _, err := p.store.GetFeedByURL(ctx, normalizedURL); err == nil {
		return db.Feed{}, 0, ErrFeedExists
	} else if !errors.Is(err, db.ErrNotFound) {
		return db.Feed{}, 0, err
	}

	feedID := FeedID(normalizedURL)
	res, err := p.fetchAndParse(ctx, parsedURL.String(), feedID, "", "")
	if err != nil {
		return db.Feed{}, 0, err
	}
	if res.notModified {
		return db.Feed{}, 0, fmt.Errorf("%w: unexpected 304 on initial fetch", ErrFetchFailed)
	}

	nowMs := time.Now().UnixMilli()
	title := strings.TrimSpace(res.parsedFeed.Title)
	if title == "" {
		title = parsedURL.Hostname()
	}

	feed := db.Feed{
		ID:           feedID,
		URL:          normalizedURL,
		Title:        title,
		SiteURL:      strings.TrimSpace(res.parsedFeed.Link),
		ETag:         res.etag,
		LastModified: res.lastModified,
		LastPolledAt: nowMs,
		CreatedAt:    nowMs,
	}

	inserted, err := p.store.CreateFeedWithArticles(ctx, feed, res.articles)
	if err != nil {
		return db.Feed{}, 0, err
	}

	if inserted > 0 && p.onNewArticles != nil {
		p.onNewArticles(ctx, feed.ID, inserted)
	}

	return feed, inserted, nil
}

// PollFeed fetches conditional updates for a single feed and persists any new articles.
func (p *Poller) PollFeed(ctx context.Context, feed db.Feed) (int, error) {
	res, err := p.fetchAndParse(ctx, feed.URL, feed.ID, feed.ETag, feed.LastModified)
	if err != nil {
		return 0, err
	}

	nowMs := time.Now().UnixMilli()
	if res.notModified {
		if _, err := p.store.SavePollResult(ctx, feed.ID, feed.ETag, feed.LastModified, nowMs, nil); err != nil {
			return 0, err
		}
		return 0, nil
	}

	etag := res.etag
	if etag == "" {
		etag = feed.ETag
	}
	lastModified := res.lastModified
	if lastModified == "" {
		lastModified = feed.LastModified
	}

	inserted, err := p.store.SavePollResult(ctx, feed.ID, etag, lastModified, nowMs, res.articles)
	if err != nil {
		return 0, err
	}

	if inserted > 0 && p.onNewArticles != nil {
		p.onNewArticles(ctx, feed.ID, inserted)
	}
	return inserted, nil
}

// PollAll polls all subscribed feeds using a bounded worker pool.
func (p *Poller) PollAll(ctx context.Context) error {
	feeds, err := p.store.ListFeeds(ctx)
	if err != nil {
		return err
	}
	if len(feeds) == 0 {
		return nil
	}

	sem := make(chan struct{}, p.maxWorkers)
	var wg sync.WaitGroup

	for _, feed := range feeds {
		if ctx.Err() != nil {
			break
		}
		wg.Add(1)
		go func(f db.Feed) {
			defer wg.Done()
			select {
			case sem <- struct{}{}:
				defer func() { <-sem }()
			case <-ctx.Done():
				return
			}

			inserted, err := p.PollFeed(ctx, f)
			if err != nil {
				slog.Warn("feed poll failed", "feed_id", f.ID, "url", f.URL, "error", err)
				return
			}
			if inserted > 0 {
				slog.Info("feed polled", "feed_id", f.ID, "new_articles", inserted)
			}
		}(feed)
	}

	wg.Wait()
	return nil
}

// TriggerRefreshAsync starts a background PollAll if one is not already running.
// It returns true if a new refresh was started, or false if one is already in flight.
func (p *Poller) TriggerRefreshAsync(ctx context.Context) bool {
	p.refreshMu.Lock()
	if p.refreshRunning {
		p.refreshMu.Unlock()
		return false
	}
	p.refreshRunning = true
	p.refreshWG.Add(1)
	p.refreshMu.Unlock()

	go func() {
		defer p.refreshWG.Done()
		defer func() {
			p.refreshMu.Lock()
			p.refreshRunning = false
			p.refreshMu.Unlock()
		}()
		if err := p.PollAll(ctx); err != nil && !errors.Is(err, context.Canceled) {
			slog.Warn("background refresh failed", "error", err)
		}
	}()
	return true
}

// Wait blocks until any in-flight TriggerRefreshAsync work completes.
func (p *Poller) Wait() {
	p.refreshWG.Wait()
}

// Run starts the periodic background feed poller until ctx is canceled.
func (p *Poller) Run(ctx context.Context, interval time.Duration) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if err := p.PollAll(ctx); err != nil && !errors.Is(err, context.Canceled) {
				slog.Warn("scheduled poll failed", "error", err)
			}
		}
	}
}

type fetchResult struct {
	notModified  bool
	etag         string
	lastModified string
	parsedFeed   *gofeed.Feed
	articles     []db.ArticleInsert
}

func (p *Poller) fetchAndParse(ctx context.Context, feedURL, feedID, etag, lastModified string) (*fetchResult, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, feedURL, nil)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidURL, err)
	}
	req.Header.Set("User-Agent", p.userAgent)
	req.Header.Set("Accept", "application/rss+xml, application/atom+xml, application/feed+json, application/xml, text/xml;q=0.9, */*;q=0.8")
	if etag != "" {
		req.Header.Set("If-None-Match", etag)
	}
	if lastModified != "" {
		req.Header.Set("If-Modified-Since", lastModified)
	}

	resp, err := p.client.Do(req)
	if err != nil {
		if errors.Is(err, ErrBlockedTarget) || errors.Is(err, ErrInvalidURL) {
			return nil, err
		}
		return nil, fmt.Errorf("%w: %v", ErrFetchFailed, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotModified {
		return &fetchResult{notModified: true}, nil
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("%w: upstream returned status %d", ErrFetchFailed, resp.StatusCode)
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxFeedBodyBytes))
	if err != nil {
		return nil, fmt.Errorf("%w: read body: %v", ErrFetchFailed, err)
	}

	parser := gofeed.NewParser()
	parsed, err := parser.Parse(bytes.NewReader(body))
	if err != nil {
		return nil, fmt.Errorf("%w: parse feed: %v", ErrFetchFailed, err)
	}

	baseFetchedAt := time.Now().UnixMilli()
	articles := make([]db.ArticleInsert, 0, len(parsed.Items))
	for i, item := range parsed.Items {
		article, ok := p.buildArticle(ctx, feedID, item, baseFetchedAt+int64(i))
		if ok {
			articles = append(articles, article)
		}
	}

	return &fetchResult{
		etag:         resp.Header.Get("ETag"),
		lastModified: resp.Header.Get("Last-Modified"),
		parsedFeed:   parsed,
		articles:     articles,
	}, nil
}

func (p *Poller) buildArticle(ctx context.Context, feedID string, item *gofeed.Item, fetchedAt int64) (db.ArticleInsert, bool) {
	if item == nil {
		return db.ArticleInsert{}, false
	}

	guid := strings.TrimSpace(item.GUID)
	link := strings.TrimSpace(item.Link)
	if guid == "" {
		guid = link
	}
	if guid == "" {
		return db.ArticleInsert{}, false
	}
	if link == "" {
		link = guid
	}

	title := strings.TrimSpace(item.Title)
	if title == "" {
		title = link
	}

	publishedAt := fetchedAt
	if item.PublishedParsed != nil {
		publishedAt = item.PublishedParsed.UnixMilli()
	} else if item.UpdatedParsed != nil {
		publishedAt = item.UpdatedParsed.UnixMilli()
	}

	author := extractAuthor(item)
	contentHTML := strings.TrimSpace(item.Content)
	if contentHTML == "" {
		contentHTML = strings.TrimSpace(item.Description)
	}

	// Many RSS feeds only ship a short excerpt; fetch and extract via readability.
	if len([]rune(StripHTML(contentHTML))) < shortContentRuneThreshold {
		if extracted, ok := p.fetchReadableContent(ctx, link); ok {
			contentHTML = extracted
		}
	}

	summary := TruncateRunes(StripHTML(contentHTML), summaryRuneLimit)

	return db.ArticleInsert{
		ID:          ArticleID(feedID, guid),
		FeedID:      feedID,
		GUID:        guid,
		URL:         link,
		Title:       title,
		Author:      author,
		Summary:     summary,
		ContentHTML: contentHTML,
		PublishedAt: publishedAt,
		FetchedAt:   fetchedAt,
	}, true
}

func (p *Poller) fetchReadableContent(ctx context.Context, articleURL string) (string, bool) {
	parsedURL, _, err := NormalizeFeedURL(articleURL)
	if err != nil {
		return "", false
	}

	reqCtx, cancel := context.WithTimeout(ctx, defaultClientTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, parsedURL.String(), nil)
	if err != nil {
		return "", false
	}
	req.Header.Set("User-Agent", p.userAgent)
	req.Header.Set("Accept", "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8")

	resp, err := p.client.Do(req)
	if err != nil {
		return "", false
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", false
	}

	ct := strings.ToLower(resp.Header.Get("Content-Type"))
	if ct != "" && !strings.Contains(ct, "text/html") && !strings.Contains(ct, "application/xhtml+xml") {
		return "", false
	}

	finalURL := parsedURL
	if resp.Request != nil && resp.Request.URL != nil {
		finalURL = resp.Request.URL
	}

	body := io.LimitReader(resp.Body, maxArticleBodyBytes)
	parsed, err := readability.FromReader(body, finalURL)
	if err != nil {
		return "", false
	}
	content := strings.TrimSpace(parsed.Content)
	if content == "" {
		return "", false
	}
	return content, true
}

func extractAuthor(item *gofeed.Item) string {
	if item.Author != nil && strings.TrimSpace(item.Author.Name) != "" {
		return strings.TrimSpace(item.Author.Name)
	}
	if len(item.Authors) > 0 {
		names := make([]string, 0, len(item.Authors))
		for _, a := range item.Authors {
			if a != nil && strings.TrimSpace(a.Name) != "" {
				names = append(names, strings.TrimSpace(a.Name))
			}
		}
		if len(names) > 0 {
			return strings.Join(names, ", ")
		}
	}
	return ""
}

// StripHTML extracts normalized plaintext from an HTML fragment.
func StripHTML(raw string) string {
	if strings.TrimSpace(raw) == "" {
		return ""
	}
	doc, err := html.Parse(strings.NewReader(raw))
	if err != nil {
		return collapseWhitespace(raw)
	}

	var b strings.Builder
	var walk func(*html.Node)
	walk = func(n *html.Node) {
		if n.Type == html.ElementNode {
			switch n.Data {
			case "script", "style", "noscript":
				return
			}
		}
		if n.Type == html.TextNode {
			b.WriteString(n.Data)
			b.WriteByte(' ')
		}
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			walk(c)
		}
	}
	walk(doc)
	return collapseWhitespace(b.String())
}

func collapseWhitespace(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	inSpace := true
	for _, r := range s {
		if unicode.IsSpace(r) {
			if !inSpace {
				b.WriteByte(' ')
				inSpace = true
			}
			continue
		}
		b.WriteRune(r)
		inSpace = false
	}
	return strings.TrimSpace(b.String())
}

// TruncateRunes truncates s to at most maxRunes runes, appending "..." when truncated.
func TruncateRunes(s string, maxRunes int) string {
	if maxRunes <= 0 {
		return ""
	}
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	if maxRunes <= 3 {
		return string(runes[:maxRunes])
	}
	return strings.TrimSpace(string(runes[:maxRunes-3])) + "..."
}
