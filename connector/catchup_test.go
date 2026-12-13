package main

import (
	"testing"
	"time"

	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
)

func TestRecentForCatchUp(t *testing.T) {
	now := time.Now()
	at := func(ago time.Duration, id string) *gmproto.Message {
		return &gmproto.Message{MessageID: id, Timestamp: now.Add(-ago).UnixMicro()}
	}
	// FetchMessages returns newest first.
	msgs := []*gmproto.Message{at(1*time.Minute, "c"), at(4*time.Minute, "b"), at(20*time.Minute, "old"), at(10*time.Minute, "a")}
	got := recentForCatchUp(msgs, now.Add(-catchUpWindow))
	var ids []string
	for _, m := range got {
		ids = append(ids, m.GetMessageID())
	}
	if len(ids) != 3 || ids[0] != "a" || ids[1] != "b" || ids[2] != "c" {
		t.Fatalf("want [a b c] oldest first without the 20-minute-old one, got %v", ids)
	}
}
