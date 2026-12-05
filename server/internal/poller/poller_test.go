package poller_test

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/mounil/rss-reader/server/internal/db"
	"github.com/mounil/rss-reader/server/internal/poller"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) {
	return f(r)
}

func clientForHandler(h http.Handler) *http.Client {
	return &http.Client{
		Timeout: 5 * time.Second,
		Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			resp := rec.Result()
			resp.Request = req
			if resp.Body == nil {
				resp.Body = io.NopCloser(bytes.NewReader(nil))
			}
			return resp, nil
		}),
	}
}

func TestNormalizeFeedURL(t *testing.T) {
	tests := []struct {
		name    string
		input   string
		want    string
		wantErr bool
	}{
		{
			name:  "normalizes scheme host default port and fragment",
			input: "  HTTPS://Example.COM:443/rss.xml#top ",
			want:  "https://example.com/rss.xml",
		},
		{
			name:  "adds root slash when path empty",
			input: "http://example.com:80",
			want:  "http://example.com/",
		},
		{
			name:    "rejects file scheme",
			input:   "file:///etc/passwd",
			wantErr: true,
		},
		{
			name:    "rejects missing host",
			input:   "https:///feed.xml",
			wantErr: true,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			_, got, err := poller.NormalizeFeedURL(tc.input)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("expected error for %q, got %q", tc.input, got)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if got != tc.want {
				t.Fatalf("got %q, want %q", got, tc.want)
			}
		})
	}
}

func TestIsBlockedIPAndSSRFClient(t *testing.T) {
	blocked := []string{
		"127.0.0.1",
		"127.0.1.1",
		"10.0.0.1",
		"172.16.5.4",
		"192.168.1.10",
		"169.254.169.254",
		"100.64.0.1",
		"0.0.0.0",
		"::1",
		"fc00::1",
		"fe80::1",
	}
	for _, s := range blocked {
		ip := net.ParseIP(s)
		if !poller.IsBlockedIP(ip) {
			t.Fatalf("expected %s to be blocked", s)
		}
	}

	allowed := []string{
		"1.1.1.1",
		"8.8.8.8",
		"2606:4700:4700::1111",
	}
	for _, s := range allowed {
		ip := net.ParseIP(s)
		if poller.IsBlockedIP(ip) {
			t.Fatalf("expected %s to be allowed", s)
		}
	}

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer ts.Close()

	client := poller.NewSSRFProtectedClient(2 * time.Second)
	_, err := client.Get(ts.URL)
	if !errors.Is(err, poller.ErrBlockedTarget) {
		t.Fatalf("expected SSRF ErrBlockedTarget against loopback server, got %v", err)
	}
}

func TestSubscribePollReadabilityAndConditionalGET(t *testing.T) {
	ctx := context.Background()
	store, err := db.Open(ctx, filepath.Join(t.TempDir(), "poller.db"))
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer store.Close()

	var feedRequests atomic.Int32
	var articleFetches atomic.Int32
	longBody := strings.Repeat("Distributed systems consensus protocols require careful failure handling. ", 8)

	const baseURL = "https://blog.example.com"
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/feed.xml":
			n := feedRequests.Add(1)
			if n == 2 {
				if r.Header.Get("If-None-Match") != `"etag-1"` {
					t.Errorf("expected If-None-Match header, got %q", r.Header.Get("If-None-Match"))
				}
				if r.Header.Get("If-Modified-Since") != "Tue, 02 Jan 2026 00:00:00 GMT" {
					t.Errorf("expected If-Modified-Since header, got %q", r.Header.Get("If-Modified-Since"))
				}
				w.WriteHeader(http.StatusNotModified)
				return
			}
			w.Header().Set("Content-Type", "application/rss+xml")
			w.Header().Set("ETag", `"etag-1"`)
			w.Header().Set("Last-Modified", "Tue, 02 Jan 2026 00:00:00 GMT")
			_, _ = fmt.Fprintf(w, `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
  <channel>
    <title>Engineering Notes</title>
    <link>%s</link>
    <item>
      <guid>short-item</guid>
      <title>Short Excerpt Item</title>
      <link>%s/posts/short</link>
      <description>Two-sentence RSS excerpt.</description>
    </item>
    <item>
      <guid>long-item</guid>
      <title>Full Content Item</title>
      <link>%s/posts/long</link>
      <content:encoded><![CDATA[<p>%s</p>]]></content:encoded>
    </item>
    <item>
      <guid>fallback-item</guid>
      <title>Fallback Item</title>
      <link>%s/posts/broken</link>
      <description>Fallback summary when article page errors.</description>
    </item>
  </channel>
</rss>`, baseURL, baseURL, baseURL, longBody, baseURL)
		case "/posts/short":
			articleFetches.Add(1)
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			_, _ = fmt.Fprint(w, `<!doctype html><html><head><title>Short Excerpt Item</title></head><body><article><h1>Short Excerpt Item</h1><p>This is the full extracted article body fetched via readability so readers get the entire essay offline without opening a browser tab. It contains multiple detailed paragraphs explaining the architecture and trade-offs.</p><p>Second paragraph with additional technical context for readability scoring.</p></article></body></html>`)
		case "/posts/long":
			t.Errorf("did not expect readability fetch for long-content item")
			w.WriteHeader(http.StatusOK)
		case "/posts/broken":
			w.WriteHeader(http.StatusInternalServerError)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	})

	p := poller.New(store, poller.WithHTTPClient(clientForHandler(handler)))
	feed, inserted, err := p.SubscribeAndFetch(ctx, baseURL+"/feed.xml")
	if err != nil {
		t.Fatalf("subscribe and fetch: %v", err)
	}
	if feed.Title != "Engineering Notes" || inserted != 3 {
		t.Fatalf("unexpected feed=%+v inserted=%d", feed, inserted)
	}
	if articleFetches.Load() != 1 {
		t.Fatalf("expected exactly 1 readability fetch, got %d", articleFetches.Load())
	}

	articles, err := store.ListArticlesSince(ctx, 0, 10)
	if err != nil {
		t.Fatalf("list articles: %v", err)
	}
	if len(articles) != 3 {
		t.Fatalf("expected 3 articles, got %d", len(articles))
	}

	byTitle := map[string]db.Article{}
	for _, a := range articles {
		byTitle[a.Title] = a
	}

	if !strings.Contains(byTitle["Short Excerpt Item"].ContentHTML, "full extracted article body fetched via readability") {
		t.Fatalf("expected readability content for short item, got %q", byTitle["Short Excerpt Item"].ContentHTML)
	}
	if byTitle["Fallback Item"].ContentHTML != "Fallback summary when article page errors." {
		t.Fatalf("expected fallback description for broken item, got %q", byTitle["Fallback Item"].ContentHTML)
	}

	// Second poll should hit 304 Not Modified and insert 0 articles.
	newCount, err := p.PollFeed(ctx, feed)
	if err != nil {
		t.Fatalf("poll feed 304: %v", err)
	}
	if newCount != 0 {
		t.Fatalf("expected 0 new articles on 304, got %d", newCount)
	}
}
