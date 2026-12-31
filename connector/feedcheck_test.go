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

func TestMissedMessagesAreForwardedAndPolled(t *testing.T) {
	r := newFeedRig(t)
	r.b.feed.lastPush = time.Now().Add(-2 * time.Minute)
	r.phone = []*gmproto.Message{feedMsg("b", time.Minute, outgoing), feedMsg("a", 90*time.Second, incoming)}
	r.b.checkFeed(context.Background())
	if !slices.Equal(r.got(), []string{"a", "b"}) || !r.b.feed.polling(time.Now()) {
		t.Fatalf("forwarded %v, polling %v", r.got(), r.b.feed.polling(time.Now()))
	}
	// While polling, a message that just came in isn't left for the next beat.
	r.phone = append(r.phone, feedMsg("c", time.Second, incoming))
	r.b.checkFeed(context.Background())
	r.b.checkFeed(context.Background())
	if !slices.Equal(r.got(), []string{"a", "b", "c"}) || r.reconnects != 0 || len(r.b.restart) != 0 {
		t.Fatalf("forwarded %v, reconnects %d, restarts %d", r.got(), r.reconnects, len(r.b.restart))
	}
}

// Messages were dropped, then pushes came back before the next beat: still a gap.
func TestGapBeforeANewPushIsFound(t *testing.T) {
	r := newFeedRig(t)
	live := feedMsg("live", 5*time.Second, incoming)
	r.b.handleEvent(context.Background(), &libgm.WrappedMessage{Message: live})
	r.phone = []*gmproto.Message{live, feedMsg("dropped", 100*time.Second, incoming)}
	r.b.checkFeed(context.Background())
	if !slices.Contains(r.got(), "dropped") {
		t.Fatalf("forwarded %v", r.got())
	}
}

func TestPushLimitAlertsStartAndEndPolling(t *testing.T) {
	r := newFeedRig(t)
	alert := func(a gmproto.AlertType) {
		r.b.handleEvent(context.Background(), &gmproto.UserAlertEvent{AlertType: a})
	}
	in := func(d time.Duration) bool { return r.b.feed.polling(time.Now().Add(d)) }
	if in(0) {
		t.Fatal("polling without a reason")
	}
	alert(gmproto.AlertType_PUSH_THROTTLE_STARTED)
	if !in(feedPollLimited - time.Minute) {
		t.Fatal("not polling during a limit")
	}
	alert(gmproto.AlertType_PUSH_THROTTLE_ENDED)
	if !in(0) || in(time.Minute) {
		t.Fatal("polling should end soon after the limit does")
	}
}

func TestDeadFeedReconnectsOnce(t *testing.T) {
	r := newFeedRig(t) // started an hour ago, no push since
	r.phone = []*gmproto.Message{feedMsg("a", time.Minute, incoming)}
	r.b.checkFeed(context.Background())
	r.phone = append(r.phone, feedMsg("b", time.Second, incoming))
	r.b.checkFeed(context.Background())
	if r.reconnects != 1 || !slices.Equal(r.got(), []string{"a", "b"}) {
		t.Fatalf("reconnects %d, forwarded %v", r.reconnects, r.got())
	}
}

func TestHealthyFeedIsLeftAlone(t *testing.T) {
	r := newFeedRig(t)
	pushed := feedMsg("pushed", 3*time.Minute, outgoing)
	r.b.handleEvent(context.Background(), &libgm.WrappedMessage{Message: pushed})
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
	if !slices.Equal(r.got(), []string{"old"}) {
		t.Fatalf("forwarded %v", r.got())
	}
}
