package main

import (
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
