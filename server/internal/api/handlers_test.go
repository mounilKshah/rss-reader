package api_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/mounil/rss-reader/server/internal/api"
	"github.com/mounil/rss-reader/server/internal/db"
	"github.com/mounil/rss-reader/server/internal/poller"
)

const (
	testToken     = "secret-test-token"
	testPWAOrigin = "https://reader.example.com"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) {
	return f(r)
}

func setupTestAPI(t *testing.T, customClient *http.Client) (http.Handler, *db.Store) {
	t.Helper()
	ctx := context.Background()
	store, err := db.Open(ctx, filepath.Join(t.TempDir(), "api.db"))
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	t.Cleanup(func() {
		_ = store.Close()
	})

	var opts []poller.Option
	if customClient != nil {
		opts = append(opts, poller.WithHTTPClient(customClient))
	}
	p := poller.New(store, opts...)
	t.Cleanup(p.Wait)

	h := api.NewHandler(store, p, ctx)
	return h.Router(testToken, testPWAOrigin), store
}

func doReq(t *testing.T, handler http.Handler, method, path, token, origin string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var buf bytes.Buffer
	if body != nil {
		if err := json.NewEncoder(&buf).Encode(body); err != nil {
			t.Fatalf("encode body: %v", err)
		}
	}
	req := httptest.NewRequest(method, path, &buf)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if origin != "" {
		req.Header.Set("Origin", origin)
	}
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	return rec
}

func TestAuthAndCORS(t *testing.T) {
	router, _ := setupTestAPI(t, nil)

	// Unauthenticated healthz succeeds.
	if rec := doReq(t, router, http.MethodGet, "/healthz", "", "", nil); rec.Code != http.StatusOK {
		t.Fatalf("expected 200 on /healthz, got %d", rec.Code)
	}

	// Missing/wrong token on /api/* returns 401.
	for _, tok := range []string{"", "wrong-token"} {
		if rec := doReq(t, router, http.MethodGet, "/api/feeds", tok, "", nil); rec.Code != http.StatusUnauthorized {
			t.Fatalf("expected 401 for token %q, got %d", tok, rec.Code)
		}
	}

	// Valid CORS preflight succeeds without auth header.
	preflight := doReq(t, router, http.MethodOptions, "/api/feeds", "", testPWAOrigin, nil)
	if preflight.Code != http.StatusNoContent {
		t.Fatalf("expected 204 on allowed preflight, got %d", preflight.Code)
	}
	if got := preflight.Header().Get("Access-Control-Allow-Origin"); got != testPWAOrigin {
		t.Fatalf("expected Allow-Origin %q, got %q", testPWAOrigin, got)
	}

	// Disallowed origin preflight is rejected.
	badPreflight := doReq(t, router, http.MethodOptions, "/api/feeds", "", "https://evil.example.com", nil)
	if badPreflight.Code != http.StatusForbidden {
		t.Fatalf("expected 403 on disallowed preflight, got %d", badPreflight.Code)
	}
}

func TestFeedSSRFValidationViaAPI(t *testing.T) {
	router, _ := setupTestAPI(t, nil)

	// Loopback URL should be blocked by SSRF protection when using production client.
	rec := doReq(t, router, http.MethodPost, "/api/feeds", testToken, "", map[string]string{"url": "http://127.0.0.1:8080/rss.xml"})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for SSRF loopback URL, got %d: %s", rec.Code, rec.Body.String())
	}

	recPrivate := doReq(t, router, http.MethodPost, "/api/feeds", testToken, "", map[string]string{"url": "http://169.254.169.254/latest/meta-data/"})
	if recPrivate.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for SSRF link-local URL, got %d: %s", recPrivate.Code, recPrivate.Body.String())
	}

	recScheme := doReq(t, router, http.MethodPost, "/api/feeds", testToken, "", map[string]string{"url": "file:///etc/passwd"})
	if recScheme.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for file:// URL, got %d", recScheme.Code)
	}
}

func TestFeedLifecycleAndArticlesEndpoints(t *testing.T) {
	var itemCount atomic.Int32
	itemCount.Store(1)
	const feedBase = "https://testblog.example.com"

	feedHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/rss+xml")
		extra := ""
		if itemCount.Load() > 1 {
			extra = fmt.Sprintf(`<item><guid>g2</guid><title>Second Post</title><link>%s/2</link><description>Second body</description></item>`, feedBase)
		}
		_, _ = fmt.Fprintf(w, `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
  <title>Test Blog</title>
  <link>%s</link>
  <item>
    <guid>g1</guid>
    <title>First Post</title>
    <link>%s/1</link>
    <description>First body</description>
  </item>
  %s
</channel></rss>`, feedBase, feedBase, extra)
	})

	client := &http.Client{
		Timeout: 5 * time.Second,
		Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
			rec := httptest.NewRecorder()
			feedHandler.ServeHTTP(rec, req)
			resp := rec.Result()
			resp.Request = req
			if resp.Body == nil {
				resp.Body = io.NopCloser(bytes.NewReader(nil))
			}
			return resp, nil
		}),
	}
	router, _ := setupTestAPI(t, client)

	// Subscribe
	createRec := doReq(t, router, http.MethodPost, "/api/feeds", testToken, testPWAOrigin, map[string]string{"url": feedBase + "/rss.xml"})
	if createRec.Code != http.StatusCreated {
		t.Fatalf("expected 201 Created, got %d: %s", createRec.Code, createRec.Body.String())
	}
	var created db.Feed
	if err := json.Unmarshal(createRec.Body.Bytes(), &created); err != nil {
		t.Fatalf("unmarshal created feed: %v", err)
	}
	if created.Title != "Test Blog" || created.ID == "" {
		t.Fatalf("unexpected created feed: %+v", created)
	}

	// Duplicate subscribe -> 409 Conflict
	dupRec := doReq(t, router, http.MethodPost, "/api/feeds", testToken, "", map[string]string{"url": feedBase + "/rss.xml"})
	if dupRec.Code != http.StatusConflict {
		t.Fatalf("expected 409 Conflict, got %d", dupRec.Code)
	}

	// List feeds
	listRec := doReq(t, router, http.MethodGet, "/api/feeds", testToken, "", nil)
	if listRec.Code != http.StatusOK {
		t.Fatalf("expected 200 OK, got %d", listRec.Code)
	}
	var feeds []db.Feed
	if err := json.Unmarshal(listRec.Body.Bytes(), &feeds); err != nil {
		t.Fatalf("unmarshal feeds: %v", err)
	}
	if len(feeds) != 1 || feeds[0].ID != created.ID {
		t.Fatalf("unexpected feeds list: %+v", feeds)
	}

	// List articles
	artRec := doReq(t, router, http.MethodGet, "/api/articles?since=0&limit=10", testToken, "", nil)
	if artRec.Code != http.StatusOK {
		t.Fatalf("expected 200 OK, got %d", artRec.Code)
	}
	var articles []db.Article
	if err := json.Unmarshal(artRec.Body.Bytes(), &articles); err != nil {
		t.Fatalf("unmarshal articles: %v", err)
	}
	if len(articles) != 1 || articles[0].Title != "First Post" {
		t.Fatalf("unexpected articles: %+v", articles)
	}

	// Invalid query params
	if badSince := doReq(t, router, http.MethodGet, "/api/articles?since=-5", testToken, "", nil); badSince.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for negative since, got %d", badSince.Code)
	}
	if badLimit := doReq(t, router, http.MethodGet, "/api/articles?limit=0", testToken, "", nil); badLimit.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for zero limit, got %d", badLimit.Code)
	}

	// Refresh feeds asynchronously
	itemCount.Store(2)
	refreshRec := doReq(t, router, http.MethodPost, "/api/feeds/refresh", testToken, "", nil)
	if refreshRec.Code != http.StatusAccepted {
		t.Fatalf("expected 202 Accepted, got %d", refreshRec.Code)
	}

	// Poll briefly until background refresh inserts the 2nd article.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		r := doReq(t, router, http.MethodGet, fmt.Sprintf("/api/articles?since=%d", articles[0].FetchedAt), testToken, "", nil)
		var delta []db.Article
		if err := json.Unmarshal(r.Body.Bytes(), &delta); err == nil && len(delta) == 1 && delta[0].Title == "Second Post" {
			goto deletedCheck
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for background refresh to ingest second article")

deletedCheck:
	// Delete feed -> 204, then 404
	delRec := doReq(t, router, http.MethodDelete, "/api/feeds/"+created.ID, testToken, "", nil)
	if delRec.Code != http.StatusNoContent {
		t.Fatalf("expected 204 No Content, got %d", delRec.Code)
	}
	delMissing := doReq(t, router, http.MethodDelete, "/api/feeds/"+created.ID, testToken, "", nil)
	if delMissing.Code != http.StatusNotFound {
		t.Fatalf("expected 404 Not Found, got %d", delMissing.Code)
	}
}
