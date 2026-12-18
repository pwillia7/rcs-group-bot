package main

import (
	"testing"

	"github.com/rs/zerolog"
	"go.mau.fi/mautrix-gmessages/pkg/libgm"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
)

// 12-18: two photos parked for full size; forwarding the first must not tell
// the agent the photos are done while the second still waits.
func TestPhotosParked(t *testing.T) {
	b := NewBridge(Config{}, nil, zerolog.Nop())
	msg := func(id, conv string) *libgm.WrappedMessage {
		return &libgm.WrappedMessage{Message: &gmproto.Message{MessageID: id, ConversationID: conv}}
	}
	if b.photosParked("c") {
		t.Fatal("nothing parked yet")
	}
	b.mediaWaits.Store("m2", msg("m2", "c"))
	b.mediaWaits.Store("x1", msg("x1", "other"))
	if !b.photosParked("c") {
		t.Error("m2 still waits in c")
	}
	b.mediaWaits.Delete("m2")
	if b.photosParked("c") {
		t.Error("only another conversation's photo is parked")
	}
}
