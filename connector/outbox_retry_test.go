package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/rs/zerolog"
)

func TestRequeueFailedSend(t *testing.T) {
	ctx := context.Background()
	store, err := newLocalStore(t.TempDir(), nil)
	if err != nil {
		t.Fatal(err)
	}
	b := &Bridge{store: store, log: zerolog.Nop()}

	// deliver marked it done before the send failed; the retry must not be skipped.
	_, _ = store.FirstSeen(ctx, "outbox-done", "image:abc", time.Hour)
	item := OutboxItem{ID: "image:abc", ConversationID: "1", MediaURL: "https://x/y.mp4"}
	if !b.requeue(ctx, item, errors.New("HTTP 401")) {
		t.Fatal("401 send was not requeued")
	}
	raw, _ := store.PopOutbox(ctx, time.Second)
	var got OutboxItem
	if err := json.Unmarshal(raw, &got); err != nil {
		t.Fatal(err)
	}
	if got.Tries != 1 || got.FirstFail == 0 || got.MediaURL != item.MediaURL {
		t.Fatalf("requeued item = %+v", got)
	}
	if first, _ := store.FirstSeen(ctx, "outbox-done", "image:abc", time.Hour); !first {
		t.Fatal("outbox-done mark was not cleared")
	}

	if b.requeue(ctx, OutboxItem{ID: "x", ConversationID: "1"}, fmt.Errorf("%w: not allowlisted", errPermanent)) {
		t.Fatal("permanent error was requeued")
	}
	if b.requeue(ctx, OutboxItem{ID: "typing:1", Kind: "typing"}, errors.New("HTTP 401")) {
		t.Fatal("typing was requeued")
	}
	old := OutboxItem{ID: "old", Tries: 3, FirstFail: time.Now().Add(-time.Hour).UnixMilli()}
	if b.requeue(ctx, old, errors.New("HTTP 401")) {
		t.Fatal("item past max age was requeued")
	}
	// Reactions: retried through a short hiccup, dropped once they'd be late.
	if !b.requeue(ctx, OutboxItem{ID: "react:1:add:👀", Kind: "reaction"}, errors.New("HTTP 401")) {
		t.Fatal("fresh reaction was not requeued")
	}
	late := OutboxItem{ID: "react:2:add:👀", Kind: "reaction", Tries: 2, FirstFail: time.Now().Add(-2 * time.Minute).UnixMilli()}
	if b.requeue(ctx, late, errors.New("HTTP 401")) {
		t.Fatal("reaction past its 90 s was requeued")
	}
}

func TestBadMediaURLIsPermanent(t *testing.T) {
	_, _, _, err := fetchMedia(context.Background(), "http://example.com/a.gif")
	if !errors.Is(err, errPermanent) {
		t.Fatalf("non-https URL error = %v, want errPermanent", err)
	}
}

// A restart cancels the outbox loop's context; the item it had popped must
// still go back on the list (2026-12-13: a picture was lost this way).
func TestRequeueAfterStop(t *testing.T) {
	store, err := newLocalStore(t.TempDir(), nil)
	if err != nil {
		t.Fatal(err)
	}
	b := &Bridge{store: ctxStore{store}, log: zerolog.Nop()}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if !b.requeue(ctx, OutboxItem{ID: "image:x", ConversationID: "1"}, errors.New("not connected (waiting for fresh cookies)")) {
		t.Fatal("item was not requeued after the loop stopped")
	}
	if raw, _ := store.PopOutbox(context.Background(), time.Second); raw == nil {
		t.Fatal("requeued item is not on the outbox")
	}
}

// ctxStore fails pushes on a cancelled context, as the Redis store does.
type ctxStore struct{ Store }

func (s ctxStore) PushOutbox(ctx context.Context, item []byte) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	return s.Store.PushOutbox(ctx, item)
}
