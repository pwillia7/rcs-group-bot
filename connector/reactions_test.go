package main

import (
	"errors"
	"fmt"
	"reflect"
	"testing"

	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
)

func TestReactionKeys(t *testing.T) {
	got := reactionKeys([]*gmproto.ReactionEntry{
		{Data: &gmproto.ReactionData{Unicode: "👎"}, ParticipantIDs: []string{"7", "3"}},
		{Data: &gmproto.ReactionData{Type: gmproto.EmojiType_LAUGH}, ParticipantIDs: []string{"5"}},
		{Data: &gmproto.ReactionData{}, ParticipantIDs: []string{"9"}}, // no emoji: skipped
	})
	want := []string{"👎|3", "👎|7", "😂|5"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v want %v", got, want)
	}
}

func TestNewReactions(t *testing.T) {
	prev := []string{"👍|3", "😂|5"}
	cur := []string{"👍|3", "👎|7"} // 😂 removed, 👎 added
	if got := newReactions(prev, cur); !reflect.DeepEqual(got, []string{"👎|7"}) {
		t.Fatalf("got %v", got)
	}
	if got := newReactions(cur, cur); len(got) != 0 {
		t.Fatalf("unchanged set reported %v", got)
	}
}

func TestReactionAction(t *testing.T) {
	for in, want := range map[string]gmproto.SendReactionRequest_Action{
		"":       gmproto.SendReactionRequest_ADD,
		"add":    gmproto.SendReactionRequest_ADD,
		"switch": gmproto.SendReactionRequest_SWITCH,
		"remove": gmproto.SendReactionRequest_REMOVE,
	} {
		got, err := reactionAction(in)
		if err != nil || got != want {
			t.Errorf("reactionAction(%q) = %v, %v; want %v", in, got, err, want)
		}
	}
	if _, err := reactionAction("undo"); !errors.Is(err, errPermanent) {
		t.Errorf("unknown action: err = %v, want errPermanent", err)
	}
	// A failed reaction is retried (a session hiccup), a malformed one isn't.
	if !retryable(OutboxItem{Kind: "reaction"}, errors.New("HTTP 401")) {
		t.Error("a reaction that hit a 401 should be retried")
	}
	if retryable(OutboxItem{Kind: "reaction"}, fmt.Errorf("%w: bad", errPermanent)) {
		t.Error("a permanent reaction error must not be retried")
	}
}
