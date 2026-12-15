package main

import (
	"context"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
)

func newTestRedisStore(t *testing.T) (*redisStore, *miniredis.Miniredis) {
	t.Helper()
	mr := miniredis.RunT(t)
	s, err := newRedisStore("redis://"+mr.Addr(), "gm", nil)
	if err != nil {
		t.Fatal(err)
	}
	return s, mr
}

// An item popped just as a restart stops the loop stays on the processing
// list, and the next loop puts it back first (2026-12-15: a video was lost).
func TestOutboxItemSurvivesUnackedPop(t *testing.T) {
	ctx := context.Background()
	s, mr := newTestRedisStore(t)
	_ = s.PushOutbox(ctx, []byte(`{"id":"image:1"}`))
	_ = s.PushOutbox(ctx, []byte(`{"id":"text:2"}`))

	raw, err := s.PopOutbox(ctx, time.Second)
	if err != nil || string(raw) != `{"id":"image:1"}` {
		t.Fatalf("pop = %q, %v", raw, err)
	}
	// The loop dies here without acking.
	if got, _ := mr.List("gm:outbox-processing"); len(got) != 1 {
		t.Fatalf("processing = %v", got)
	}

	n, err := s.RecoverOutbox(ctx)
	if err != nil || n != 1 {
		t.Fatalf("recover = %d, %v", n, err)
	}
	raw, _ = s.PopOutbox(ctx, time.Second)
	if string(raw) != `{"id":"image:1"}` {
		t.Fatalf("recovered item should go first, got %q", raw)
	}
	if err := s.AckOutbox(ctx, raw); err != nil {
		t.Fatal(err)
	}
	if mr.Exists("gm:outbox-processing") {
		t.Fatal("ack left the item on the processing list")
	}
	raw, _ = s.PopOutbox(ctx, time.Second)
	if string(raw) != `{"id":"text:2"}` {
		t.Fatalf("second item = %q", raw)
	}
}
