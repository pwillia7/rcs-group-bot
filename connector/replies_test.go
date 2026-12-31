package main

import (
	"context"
	"errors"
	"testing"

	"github.com/rs/zerolog"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
)

func TestFindReply(t *testing.T) {
	ctx := context.Background()
	store, err := newLocalStore(t.TempDir(), nil)
	if err != nil {
		t.Fatal(err)
	}
	b := NewBridge(Config{BotMarkers: []string{"🤖"}}, store, zerolog.Nop())
	conv := &gmproto.Conversation{ConversationID: "1"}
	text := func(s string) *gmproto.MessageInfo {
		return &gmproto.MessageInfo{Data: &gmproto.MessageInfo_MessageContent{MessageContent: &gmproto.MessageContent{Content: s}}}
	}
	media := func(m string) *gmproto.MessageInfo {
		return &gmproto.MessageInfo{Data: &gmproto.MessageInfo_MediaContent{MediaContent: &gmproto.MediaContent{MimeType: m}}}
	}
	pages := [][]*gmproto.Message{
		{{MessageID: "9", MessageInfo: []*gmproto.MessageInfo{text("newest")}}},
		{{MessageID: "5", Timestamp: 7_000_000, MessageInfo: []*gmproto.MessageInfo{text("look"), media("image/jpeg")}},
			{MessageID: "4", MessageInfo: []*gmproto.MessageInfo{text("🤖 hello")}}},
	}
	calls := 0
	fetch := func(_ context.Context, c *gmproto.Cursor) (*gmproto.ListMessagesResponse, error) {
		i := 0
		if c != nil {
			i = 1
		}
		calls++
		resp := &gmproto.ListMessagesResponse{Messages: pages[i]}
		if i == 0 {
			resp.Cursor = &gmproto.Cursor{LastItemID: "9"}
		}
		return resp, nil
	}
	// On the second page; the key matches where stashImages put it (its index in the message).
	r := b.findReply(ctx, conv, "5", fetch)
	if !r.Found || r.Text != "look" || len(r.MediaKeys) != 1 || r.MediaKeys[0] != "media:5:1" || r.Timestamp != 7000 || r.FromBot || calls != 2 {
		t.Fatalf("got %+v after %d calls", r, calls)
	}
	if r := b.findReply(ctx, conv, "4", fetch); !r.FromBot || r.Text != "hello" {
		t.Fatalf("bot message: %+v", r)
	}
	if r := b.findReply(ctx, conv, "1", fetch); r.Found {
		t.Fatalf("missing message: %+v", r)
	}

	down := func(context.Context, *gmproto.Cursor) (*gmproto.ListMessagesResponse, error) {
		return nil, errors.New("offline")
	}
	if r := b.findReply(ctx, conv, "77", down); r.Found || r.MessageID != "77" {
		t.Fatalf("failed lookup: %+v", r)
	}
}
