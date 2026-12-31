package main

import (
	"context"
	"sync"
	"time"

	"go.mau.fi/mautrix-gmessages/pkg/libgm"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
)

// The phone can stop pushing new messages while everything else works: it
// answers pings and requests and the long-poll stays open, so neither libgm nor
// the heartbeat notices (seen once: deaf until a manual restart, with
// nothing logged). So every beat, unless a message came in since the
// last one, ask the phone for the latest messages and compare. One that was
// never pushed means the feed is dead: reconnect, which subscribes again, and
// if messages are still missed soon after, restart the process.

const (
	feedGrace        = 45 * time.Second // a newer message may still be on its way
	feedRestartAfter = 10 * time.Minute // missing messages again this soon after a reconnect: restart
	feedRemember     = time.Hour        // longer than catchUpWindow, the oldest message compared
)

// feedWatch remembers which messages the connector already knows about.
type feedWatch struct {
	mu          sync.Mutex
	known       map[string]time.Time // message ID -> when noted
	lastPush    time.Time
	reconnected time.Time
}

func (f *feedWatch) note(now time.Time, ids ...string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.known == nil {
		f.known = map[string]time.Time{}
	}
	for _, id := range ids {
		f.known[id] = now
	}
}

// pushed: the phone sent this message (or an update to it) by itself.
func (f *feedWatch) pushed(now time.Time, id string) {
	f.note(now, id)
	f.mu.Lock()
	f.lastPush = now
	f.mu.Unlock()
}

// quiet reports whether nothing was pushed for a whole beat.
func (f *feedWatch) quiet(now time.Time) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return now.Sub(f.lastPush) >= beatInterval
}

// missed returns the messages the phone has but never pushed, oldest first.
func (f *feedWatch) missed(now, started time.Time, msgs []*gmproto.Message) []*gmproto.Message {
	cutoff := now.Add(-catchUpWindow)
	if started.After(cutoff) {
		cutoff = started // older ones are the catch-up's job
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	for id, at := range f.known {
		if now.Sub(at) > feedRemember {
			delete(f.known, id)
		}
	}
	var out []*gmproto.Message
	for _, m := range recentForCatchUp(msgs, cutoff) {
		done, _ := isDelivered(m.GetMessageStatus().GetStatus())
		_, known := f.known[m.GetMessageID()]
		if done && !known && now.Sub(time.UnixMicro(m.GetTimestamp())) >= feedGrace {
			out = append(out, m)
		}
	}
	return out
}

// needsRestart records a reconnect, or reports that the last one didn't help.
func (f *feedWatch) needsRestart(now time.Time) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	if !f.reconnected.IsZero() && now.Sub(f.reconnected) < feedRestartAfter {
		return true
	}
	f.reconnected = now
	return false
}

func messageIDs(msgs []*gmproto.Message) []string {
	ids := make([]string, len(msgs))
	for i, m := range msgs {
		ids[i] = m.GetMessageID()
	}
	return ids
}

func (b *Bridge) latestMessages(ctx context.Context, convID string) ([]*gmproto.Message, error) {
	if b.latestFn != nil {
		return b.latestFn(ctx, convID)
	}
	resp, err := b.cli.FetchMessages(ctx, convID, catchUpCount, nil)
	return resp.GetMessages(), err
}

func (b *Bridge) reconnect(ctx context.Context) error {
	if b.reconnectFn != nil {
		return b.reconnectFn(ctx)
	}
	return b.cli.Reconnect(ctx)
}

// checkFeed runs on every beat.
func (b *Bridge) checkFeed(ctx context.Context) {
	if s, _ := b.state.Load().(string); s != "ok" || b.phoneDown.Load() != 0 || b.catchingUp.Load() || !b.feed.quiet(time.Now()) {
		return
	}
	if !b.checkingFeed.CompareAndSwap(false, true) {
		return
	}
	defer b.checkingFeed.Store(false)

	var missed []*gmproto.Message
	for convID := range b.cfg.AllowedConversations {
		msgs, err := b.latestMessages(ctx, convID)
		if err != nil {
			b.log.Warn().Err(err).Str("conversation_id", convID).Msg("feed check failed")
			continue
		}
		missed = append(missed, b.feed.missed(time.Now(), b.started, msgs)...)
	}
	if len(missed) == 0 || ctx.Err() != nil {
		return
	}
	if b.feed.needsRestart(time.Now()) {
		// Leave the messages to the new process's catch-up: one marked as seen
		// here could be cut off by the exit and lost.
		b.log.Error().Strs("message_ids", messageIDs(missed)).Msg("still missing messages after a reconnect; restarting")
		b.notify(ctx, "feed-stalled", time.Hour, 3, "bot: restarting the connector",
			"The phone stopped passing on new messages and a reconnect didn't help.")
		b.requestRestart("message feed stalled")
		return
	}
	b.log.Warn().Strs("message_ids", messageIDs(missed)).Msg("the phone has messages it never pushed; reconnecting")
	b.feed.note(time.Now(), messageIDs(missed)...)
	if err := b.reconnect(ctx); err != nil {
		b.log.Err(err).Msg("reconnect after a stalled feed")
	}
	// The reconnect also schedules a catch-up; the "seen" set keeps a message
	// from being forwarded twice.
	for _, m := range missed {
		b.processMessage(ctx, &libgm.WrappedMessage{Message: m}, false, 0)
	}
}
