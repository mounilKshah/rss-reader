package api

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/go-chi/chi/v5/middleware"

	"github.com/mounil/rss-reader/server/internal/db"
	"github.com/mounil/rss-reader/server/internal/poller"
)

// Handler serves the REST API endpoints.
type Handler struct {
	store      *db.Store
	poller     *poller.Poller
	refreshCtx context.Context
}

// NewHandler constructs an API Handler.
func NewHandler(store *db.Store, p *poller.Poller, refreshCtx context.Context) *Handler {
	if refreshCtx == nil {
		refreshCtx = context.Background()
	}
	return &Handler{
		store:      store,
		poller:     p,
		refreshCtx: refreshCtx,
	}
}

// Router builds the HTTP router with CORS, Bearer authentication, and all Milestone 1 routes.
func (h *Handler) Router(apiToken, pwaOrigin string) http.Handler {
	r := chi.NewRouter()
	r.Use(middleware.Recoverer)
	r.Use(CORS(pwaOrigin))

	r.Get("/healthz", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	})

	r.Route("/api", func(r chi.Router) {
		r.Use(BearerAuth(apiToken))

		r.Get("/feeds", h.listFeeds)
		r.Post("/feeds", h.createFeed)
		r.Delete("/feeds/{id}", h.deleteFeed)
		r.Post("/feeds/refresh", h.refreshFeeds)
		r.Get("/articles", h.listArticles)
	})

	return r
}

func (h *Handler) listFeeds(w http.ResponseWriter, r *http.Request) {
	feeds, err := h.store.ListFeeds(r.Context())
	if err != nil {
		slog.Error("list feeds failed", "error", err)
		writeError(w, http.StatusInternalServerError, "failed to list feeds")
		return
	}
	writeJSON(w, http.StatusOK, feeds)
}

func (h *Handler) createFeed(w http.ResponseWriter, r *http.Request) {
	var req struct {
		URL string `json:"url"`
	}

	dec := json.NewDecoder(io.LimitReader(r.Body, 1<<16))
	if err := dec.Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON request body")
		return
	}
	if strings.TrimSpace(req.URL) == "" {
		writeError(w, http.StatusBadRequest, "url is required")
		return
	}

	feed, _, err := h.poller.SubscribeAndFetch(r.Context(), req.URL)
	if err != nil {
		switch {
		case errors.Is(err, poller.ErrInvalidURL), errors.Is(err, poller.ErrBlockedTarget):
			writeError(w, http.StatusBadRequest, err.Error())
		case errors.Is(err, poller.ErrFeedExists):
			writeError(w, http.StatusConflict, err.Error())
		case errors.Is(err, poller.ErrFetchFailed):
			writeError(w, http.StatusBadGateway, err.Error())
		default:
			slog.Error("create feed failed", "url", req.URL, "error", err)
			writeError(w, http.StatusInternalServerError, "failed to subscribe to feed")
		}
		return
	}

	writeJSON(w, http.StatusCreated, feed)
}

func (h *Handler) deleteFeed(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	if id == "" {
		writeError(w, http.StatusBadRequest, "feed id is required")
		return
	}

	deleted, err := h.store.DeleteFeed(r.Context(), id)
	if err != nil {
		slog.Error("delete feed failed", "feed_id", id, "error", err)
		writeError(w, http.StatusInternalServerError, "failed to delete feed")
		return
	}
	if !deleted {
		writeError(w, http.StatusNotFound, "feed not found")
		return
	}

	w.WriteHeader(http.StatusNoContent)
}

func (h *Handler) refreshFeeds(w http.ResponseWriter, r *http.Request) {
	started := h.poller.TriggerRefreshAsync(h.refreshCtx)
	writeJSON(w, http.StatusAccepted, map[string]any{
		"status":  "accepted",
		"started": started,
	})
}

func (h *Handler) listArticles(w http.ResponseWriter, r *http.Request) {
	var since int64
	if rawSince := r.URL.Query().Get("since"); rawSince != "" {
		parsed, err := strconv.ParseInt(rawSince, 10, 64)
		if err != nil || parsed < 0 {
			writeError(w, http.StatusBadRequest, "since must be a non-negative integer epoch ms")
			return
		}
		since = parsed
	}

	limit := 100
	if rawLimit := r.URL.Query().Get("limit"); rawLimit != "" {
		parsed, err := strconv.Atoi(rawLimit)
		if err != nil || parsed <= 0 {
			writeError(w, http.StatusBadRequest, "limit must be a positive integer")
			return
		}
		if parsed > 500 {
			parsed = 500
		}
		limit = parsed
	}

	articles, err := h.store.ListArticlesSince(r.Context(), since, limit)
	if err != nil {
		slog.Error("list articles failed", "since", since, "limit", limit, "error", err)
		writeError(w, http.StatusInternalServerError, "failed to list articles")
		return
	}
	writeJSON(w, http.StatusOK, articles)
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(payload); err != nil {
		slog.Warn("encode JSON response failed", "error", err)
	}
}

func writeError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, map[string]string{"error": message})
}
