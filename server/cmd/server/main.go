package main

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"sync"
	"syscall"
	"time"

	"github.com/mounil/rss-reader/server/internal/api"
	"github.com/mounil/rss-reader/server/internal/db"
	"github.com/mounil/rss-reader/server/internal/poller"
)

const (
	defaultPort         = "8080"
	defaultDBPath       = "./data/rss.db"
	defaultPollInterval = 20 * time.Minute
	pruneInterval       = 24 * time.Hour
	retentionPeriod     = 90 * 24 * time.Hour
)

func main() {
	logger := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo}))
	slog.SetDefault(logger)

	apiToken := os.Getenv("RSS_API_TOKEN")
	if apiToken == "" {
		slog.Error("RSS_API_TOKEN environment variable is required")
		os.Exit(1)
	}

	port := envOrDefault("PORT", defaultPort)
	dbPath := envOrDefault("DB_PATH", defaultDBPath)
	pwaOrigin := os.Getenv("PWA_ORIGIN")
	pollInterval := defaultPollInterval
	if raw := os.Getenv("POLL_INTERVAL"); raw != "" {
		d, err := time.ParseDuration(raw)
		if err != nil || d <= 0 {
			slog.Error("invalid POLL_INTERVAL", "value", raw, "error", err)
			os.Exit(1)
		}
		pollInterval = d
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	store, err := db.Open(ctx, dbPath)
	if err != nil {
		slog.Error("failed to open database", "path", dbPath, "error", err)
		os.Exit(1)
	}
	defer func() {
		if err := store.Close(); err != nil {
			slog.Warn("database close error", "error", err)
		}
	}()

	feedPoller := poller.New(store)
	handler := api.NewHandler(store, feedPoller, ctx)

	srv := &http.Server{
		Addr:              ":" + port,
		Handler:           handler.Router(apiToken, pwaOrigin),
		ReadHeaderTimeout: 10 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	var bgWG sync.WaitGroup
	bgWG.Add(2)
	go func() {
		defer bgWG.Done()
		feedPoller.Run(ctx, pollInterval)
	}()
	go func() {
		defer bgWG.Done()
		runPruner(ctx, store)
	}()

	errCh := make(chan error, 1)
	go func() {
		slog.Info("starting rss-reader server", "addr", srv.Addr, "db_path", dbPath, "poll_interval", pollInterval.String())
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
		}
		close(errCh)
	}()

	select {
	case err := <-errCh:
		if err != nil {
			slog.Error("http server error", "error", err)
			stop()
		}
	case <-ctx.Done():
		slog.Info("shutdown signal received")
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := srv.Shutdown(shutdownCtx); err != nil {
		slog.Warn("http server shutdown error", "error", err)
	}

	bgWG.Wait()
	feedPoller.Wait()
	slog.Info("server stopped cleanly")
}

func runPruner(ctx context.Context, store *db.Store) {
	ticker := time.NewTicker(pruneInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			cutoff := time.Now().Add(-retentionPeriod).UnixMilli()
			deleted, err := store.PruneOldArticles(ctx, cutoff)
			if err != nil && !errors.Is(err, context.Canceled) {
				slog.Warn("retention pruning failed", "error", err)
				continue
			}
			if deleted > 0 {
				slog.Info("pruned expired articles", "count", deleted)
			}
		}
	}
}

func envOrDefault(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}
