package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"sync"
	"testing"
	"time"

	"go.mau.fi/mautrix-gmessages/pkg/libgm"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
)

func feedMsg(id string, ago time.Duration, status gmproto.MessageStatusType) *gmproto.Message {
	return &gmproto.Message{
		MessageID: id, ConversationID: "1", Timestamp: time.Now().Add(-ago).UnixMicro(),
		MessageStatus: &gmproto.MessageStatus{Status: status},
		MessageInfo: []*gmproto.MessageInfo{{Data: &gmproto.MessageInfo_MessageContent{
			MessageContent: &gmproto.MessageContent{Content: "bot are you there"}}}},
	}
}

type feedRig struct {
	b          *Bridge
	mu         sync.Mutex
	forwarded  []string
	phone      []*gmproto.Message
	fetches    int
	reconnects int
}

func newFeedRig(t *testing.T) *feedRig {
	r := &feedRig{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		var evt InboundEvent
		_ = json.NewDecoder(req.Body).Decode(&evt)
		if evt.Type == "message" {
			r.mu.Lock()
			r.forwarded = append(r.forwarded, evt.MessageID)
			r.mu.Unlock()
		}
	}))
	t.Cleanup(srv.Close)
	r.b, _ = holdBridge(t, &fakePhone{})
	r.b.cfg.WebhookURL, r.b.cfg.WebhookSecret = srv.URL, "s"
	r.b.http = srv.Client()
	r.b.restart = make(chan string, 1)
	r.b.started = time.Now().Add(-time.Hour)
	r.b.state.Store("ok")
	r.b.latestFn = func(context.Context, string) ([]*gmproto.Message, error) { r.fetches++; return r.phone, nil }
	r.b.reconnectFn = func(context.Context) error { r.reconnects++; return nil }
	return r
}

func (r *feedRig) got() []string { r.mu.Lock(); defer r.mu.Unlock(); return slices.Clone(r.forwarded) }

const incoming, outgoing = gmproto.MessageStatusType_INCOMING_COMPLETE, gmproto.MessageStatusType_OUTGOING_COMPLETE

func TestStalledFeedReconnectsAndForwards(t *testing.T) {
	r := newFeedRig(t)
	r.phone = []*gmproto.Message{feedMsg("b", time.Minute, outgoing), feedMsg("a", 2*time.Minute, incoming)}
	r.b.checkFeed(context.Background())
	if r.reconnects != 1 || !slices.Equal(r.got(), []string{"a", "b"}) {
		t.Fatalf("reconnects %d, forwarded %v", r.reconnects, r.got())
	}
	// Nothing new: neither again.
	r.b.checkFeed(context.Background())
	if r.reconnects != 1 || len(r.got()) != 2 || len(r.b.restart) != 0 {
		t.Fatalf("second check acted: reconnects %d, forwarded %v", r.reconnects, r.got())
	}
	// Missing messages again: restart, and leave them to the next process.
	r.phone = append(r.phone, feedMsg("c", time.Minute, incoming))
	r.b.checkFeed(context.Background())
	if seen, _ := r.b.store.Has(context.Background(), "seen", "c"); len(r.b.restart) != 1 || r.reconnects != 1 || seen {
		t.Fatalf("restarts %d, reconnects %d, seen %v", len(r.b.restart), r.reconnects, seen)
	}
}

func TestHealthyFeedIsLeftAlone(t *testing.T) {
	r := newFeedRig(t)
	pushed := feedMsg("pushed", 3*time.Minute, outgoing)
	r.b.handleEvent(context.Background(), &libgm.WrappedMessage{Message: pushed})
	r.b.checkFeed(context.Background())
	if r.fetches != 0 {
		t.Fatal("asked the phone although a message had just come in")
	}
	r.b.feed.lastPush = time.Now().Add(-time.Hour)
	r.phone = []*gmproto.Message{
		pushed,
		feedMsg("just-sent", 5*time.Second, incoming),
		feedMsg("still-sending", time.Minute, gmproto.MessageStatusType_OUTGOING_RESENDING),
		feedMsg("history", 20*time.Minute, incoming),
	}
	r.b.checkFeed(context.Background())
	if r.fetches != 1 || r.reconnects != 0 || len(r.b.restart) != 0 {
		t.Fatalf("fetches %d, reconnects %d", r.fetches, r.reconnects)
	}
}

func TestFeedCheckWaitsWhenNotConnected(t *testing.T) {
	r := newFeedRig(t)
	r.phone = []*gmproto.Message{feedMsg("a", time.Minute, incoming)}
	r.b.state.Store("need-cookies")
	r.b.checkFeed(context.Background())
	r.b.state.Store("ok")
	r.b.markPhoneDown()
	r.b.checkFeed(context.Background())
	if r.fetches != 0 {
		t.Fatal("asked a phone that isn't connected")
	}
	r.b.phoneDown.Store(0)
	r.b.latestFn = func(context.Context, string) ([]*gmproto.Message, error) { return nil, errors.New("timeout") }
	r.b.checkFeed(context.Background())
	if r.reconnects != 0 {
		t.Fatal("reconnected on a failed check")
	}
}

// A replayed message is dropped by processMessage, so it doesn't count as received.
func TestReplayedMessageStillCountsAsMissed(t *testing.T) {
	r := newFeedRig(t)
	m := feedMsg("old", time.Minute, incoming)
	r.b.handleEvent(context.Background(), &libgm.WrappedMessage{Message: m, IsOld: true})
	r.phone = []*gmproto.Message{m}
	r.b.checkFeed(context.Background())
	if r.reconnects != 1 || !slices.Equal(r.got(), []string{"old"}) {
		t.Fatalf("reconnects %d, forwarded %v", r.reconnects, r.got())
	}
}
