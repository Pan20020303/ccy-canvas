package cache

import (
	"context"
	"net"
	"testing"
	"time"
)

func TestSilentCacheReturnsMissWithoutRetrying(t *testing.T) {
	// The listener accepts the TCP handshake, but never replies to Redis.
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	cache := NewJSONCache(listener.Addr().String(), "", 0, "test")
	defer cache.Close()
	opts := cache.client.Options()
	if opts.DialerRetries != 1 || opts.MaxRetries != 0 || !opts.ContextTimeoutEnabled {
		t.Fatalf("cache may retry or ignore the caller deadline")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	started := time.Now()
	if cache.Get(ctx, "task", new(string)) {
		t.Fatal("unexpected hit")
	}
	if elapsed := time.Since(started); elapsed > 2*time.Second {
		t.Fatalf("stalled cache held request for %s", elapsed)
	}
	if ctx.Err() != nil {
		t.Fatalf("no time left to query Postgres: %v", ctx.Err())
	}
}
