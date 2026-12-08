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
}
