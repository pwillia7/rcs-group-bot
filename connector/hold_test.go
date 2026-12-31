package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/rs/zerolog"
	"go.mau.fi/mautrix-gmessages/pkg/libgm"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/events"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
)

// fakePhone records what reaches Google; while off, sends time out as libgm's do.
type fakePhone struct {
	mu   sync.Mutex
	err  error
	sent []string
}

func (p *fakePhone) setErr(err error) { p.mu.Lock(); p.err = err; p.mu.Unlock() }
func (p *fakePhone) got() []string    { p.mu.Lock(); defer p.mu.Unlock(); return slices.Clone(p.sent) }

func (p *fakePhone) send(_ context.Context, req *gmproto.SendMessageRequest) (*gmproto.SendMessageResponse, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	info := req.GetMessagePayload().GetMessageInfo()[0]
	if info.GetMediaContent() != nil {
		p.sent = append(p.sent, "<media>")
	} else {
		p.sent = append(p.sent, info.GetMessageContent().GetContent())
	}
	if p.err != nil {
		return nil, p.err
	}
	return &gmproto.SendMessageResponse{Status: gmproto.SendMessageResponse_SUCCESS}, nil
}

func holdBridge(t *testing.T, p *fakePhone) (*Bridge, *redisStore) {
	t.Helper()
	store, _ := newTestRedisStore(t)
	b := &Bridge{
		store: store, log: zerolog.Nop(), cli: &libgm.Client{},
		cfg:    Config{AllowedConversations: map[string]struct{}{"1": {}}, BotMarker: "🦙", BotMarkers: []string{"🦙"}},
		sendFn: p.send,
		mediaFn: func(context.Context, string) (*gmproto.MessageInfo, error) {
			return &gmproto.MessageInfo{Data: &gmproto.MessageInfo_MediaContent{MediaContent: &gmproto.MediaContent{}}}, nil
		},
	}
	b.convs.Store("1", &gmproto.Conversation{ConversationID: "1"})
	return b, store
}

func push(t *testing.T, s Store, item OutboxItem) {
	t.Helper()
	raw, _ := json.Marshal(item)
	if err := s.PushOutbox(context.Background(), raw); err != nil {
		t.Fatal(err)
	}
}

func eventually(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for end := time.Now().Add(5 * time.Second); time.Now().Before(end); time.Sleep(10 * time.Millisecond) {
		if ok() {
			return
		}
	}
	t.Fatalf("timed out waiting for %s", what)
}

var errOff = fmt.Errorf("%w in 1m0s", libgm.ErrPhoneNotResponding)

// Seen once: the phone died as a video was posted, and its marker went out 16 times.
func TestPhoneOffSendsNothingTwice(t *testing.T) {
	phone := &fakePhone{err: errOff}
	b, store := holdBridge(t, phone)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	defer func() {
		cancel()
		_ = store.PushOutbox(context.Background(), []byte("{}")) // wake the blocking pop
		<-done
	}()
	push(t, store, OutboxItem{ID: "image:1", ConversationID: "1", MediaURL: "https://x/y.mp4", Text: "🦙"})
	push(t, store, OutboxItem{ID: "text:2", ConversationID: "1", Text: "🦙 second"})
	go func() { b.runOutbox(ctx); close(done) }()

	held := func() int64 { n, _ := store.rdb.LLen(ctx, "gm:outbox-held").Result(); return n }
	eventually(t, "both items held", func() bool { return held() == 2 })
	time.Sleep(200 * time.Millisecond)
	if got := phone.got(); !slices.Equal(got, []string{"🦙"}) {
		t.Fatalf("while off, sent %q; want the marker once", got)
	}

	phone.setErr(nil)
	b.handleEvent(ctx, &events.PhoneRespondingAgain{})
	want := []string{"🦙", "<media>", "🦙 second"}
	eventually(t, "everything sent", func() bool { return len(phone.got()) >= len(want) })
	time.Sleep(200 * time.Millisecond)
	if got := phone.got(); !slices.Equal(got, want) {
		t.Fatalf("sent %q, want %q", got, want)
	}
	if held() != 0 {
		t.Fatal("items still held")
	}
}

// The timeout sets phoneDown even if libgm never saw the phone fail, so any
// data from the phone must clear it.
func TestPhoneDataEndsHold(t *testing.T) {
	b, _ := holdBridge(t, &fakePhone{})
	b.markPhoneDown()
	b.handleEvent(context.Background(), &gmproto.Settings{})
	if b.phoneDown.Load() != 0 {
		t.Fatal("still marked down after data from the phone")
	}
}

// Real failures are still reported, so they are still retried.
func TestRealSendFailureStillFails(t *testing.T) {
	b, _ := holdBridge(t, &fakePhone{err: errors.New("HTTP 401")})
	err := b.deliver(context.Background(), &OutboxItem{ID: "a", ConversationID: "1", Text: "🦙 hi"})
	if err == nil || waitsForPhone(err) {
		t.Fatalf("err = %v, want the 401", err)
	}
}

func TestHoldKeepsRetryBudgetAndExpires(t *testing.T) {
	ctx := context.Background()
	b, store := holdBridge(t, &fakePhone{})
	_, _ = store.FirstSeen(ctx, "outbox-done", "a", time.Hour)
	if !b.hold(ctx, OutboxItem{ID: "a", Tries: 5, FirstFail: 1}) {
		t.Fatal("not held")
	}
	b.releaseHeld(ctx)
	raw, _ := store.PopOutbox(ctx, time.Second)
	var got OutboxItem
	if err := json.Unmarshal(raw, &got); err != nil {
		t.Fatal(err)
	}
	if got.Tries != 0 || got.FirstFail != 0 || got.HeldAt == 0 || heldTooLong(got) {
		t.Fatalf("released item = %+v", got)
	}
	if seen, _ := store.Has(ctx, "outbox-done", "a"); seen {
		t.Fatal("outbox-done mark would skip the released item")
	}
	got.HeldAt = time.Now().Add(-holdMaxAge - time.Minute).UnixMilli()
	if !heldTooLong(got) {
		t.Fatal("old item not expired")
	}
}
