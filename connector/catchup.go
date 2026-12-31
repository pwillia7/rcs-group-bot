package main

import (
	"context"
	"sort"
	"time"

	"go.mau.fi/mautrix-gmessages/pkg/libgm"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
)

// While no connector is listening (a deploy handoff, a host move, a crash, a
// long-poll outage), messages still reach the phone. When the long-poll comes
// back, Google replays what it queued, but libgm flags that batch IsOld and
// processMessage drops it, so those messages were lost (2026-12-13: a question
// sent during a deploy never reached the bot). After every (re)connect, fetch
// each allowed conversation's latest messages and run the recent ones through
// processMessage. Its "seen" set (14 days) skips anything already forwarded,
// and its echo checks skip the bot's own sends.

const (
	catchUpCount  = 25               // latest messages fetched per conversation
	catchUpWindow = 15 * time.Minute // older than this is history, not a missed message
	catchUpDelay  = 3 * time.Second  // let the live replay batch settle first
)

// recentForCatchUp returns the messages sent after cutoff, oldest first.
func recentForCatchUp(msgs []*gmproto.Message, cutoff time.Time) []*gmproto.Message {
	var out []*gmproto.Message
	for _, m := range msgs {
		if time.UnixMicro(m.GetTimestamp()).After(cutoff) {
			out = append(out, m)
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].GetTimestamp() < out[j].GetTimestamp() })
	return out
}

func (b *Bridge) scheduleCatchUp(ctx context.Context) {
	if !b.catchingUp.CompareAndSwap(false, true) {
		return
	}
	go func() {
		defer b.catchingUp.Store(false)
		select {
		case <-ctx.Done():
			return
		case <-time.After(catchUpDelay):
		}
		b.catchUp(ctx)
	}()
}

func (b *Bridge) catchUp(ctx context.Context) {
	if b.cli == nil {
		return
	}
	cutoff := time.Now().Add(-catchUpWindow)
	for convID := range b.cfg.AllowedConversations {
		resp, err := b.cli.FetchMessages(ctx, convID, catchUpCount, nil)
		if err != nil {
			b.log.Warn().Err(err).Str("conversation_id", convID).Msg("catch-up fetch failed")
			continue
		}
		recent := recentForCatchUp(resp.GetMessages(), cutoff)
		b.feed.note(time.Now(), messageIDs(recent)...) // or checkFeed takes them for missed
		b.log.Info().Str("conversation_id", convID).Int("recent", len(recent)).Msg("catching up on messages sent while disconnected")
		for _, m := range recent {
			b.processMessage(ctx, &libgm.WrappedMessage{Message: m}, false, 0)
		}
	}
}
