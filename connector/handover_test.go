package main

import (
	"bytes"
	"context"
	"testing"
	"time"

	"github.com/rs/zerolog"
)

// A blocking pop ignores cancellation, so a stopping connector can still be
// handed an item pushed after it gave up the lease. It must leave it for the
// new one (seen once: a video vanished on a deploy; the failed "already
// sent?" check was read as "yes" and the item was acked, with nothing logged).
func TestStoppingLoopLeavesItemForTheNext(t *testing.T) {
	b, s := holdBridge(t, &fakePhone{})
	var logs bytes.Buffer
	b.log = zerolog.New(&logs)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { b.runOutbox(ctx); close(done) }()
	time.Sleep(200 * time.Millisecond) // in the blocking pop
	cancel()
	time.Sleep(50 * time.Millisecond)
	item := `{"id":"image:v","conversationId":"1","mediaUrl":"https://x/y.mp4","text":"hi"}`
	if err := s.PushOutbox(context.Background(), []byte(item)); err != nil {
		t.Fatal(err)
	}
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("loop did not stop")
	}
	bg := context.Background()
	out, _ := s.rdb.LRange(bg, "gm:outbox", 0, -1).Result()
	proc, _ := s.rdb.LRange(bg, "gm:outbox-processing", 0, -1).Result()
	if marked, _ := s.Has(bg, "outbox-done", "image:v"); len(out) != 1 || len(proc) != 0 || marked {
		t.Fatalf("item lost: outbox %v, processing %v, logs %s", out, proc, logs.String())
	}
}
