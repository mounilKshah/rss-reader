package db

// Feed represents a subscribed RSS or Atom feed.
type Feed struct {
	ID           string `json:"id"`
	URL          string `json:"url"`
	Title        string `json:"title"`
	SiteURL      string `json:"siteUrl,omitempty"`
	ETag         string `json:"-"`
	LastModified string `json:"-"`
	LastPolledAt int64  `json:"lastPolledAt"`
	CreatedAt    int64  `json:"createdAt"`
}

// Article represents a persisted feed item returned by the REST API.
type Article struct {
	ID          string  `json:"id"`
	FeedID      string  `json:"feedId"`
	URL         string  `json:"url"`
	Title       string  `json:"title"`
	Author      string  `json:"author,omitempty"`
	Summary     string  `json:"summary"`
	ContentHTML string  `json:"contentHtml"`
	PublishedAt int64   `json:"publishedAt"`
	FetchedAt   int64   `json:"fetchedAt"`
	ClusterID   *string `json:"clusterId"`
}

// ArticleInsert holds all fields required to persist a newly fetched article.
type ArticleInsert struct {
	ID          string
	FeedID      string
	GUID        string
	URL         string
	Title       string
	Author      string
	Summary     string
	ContentHTML string
	PublishedAt int64
	FetchedAt   int64
}
