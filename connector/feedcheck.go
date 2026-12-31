package main

import (
	"context"
	"sync"
	"time"

	"go.mau.fi/mautrix-gmessages/pkg/libgm"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
)

// Google Messages limits how much it pushes to a linked device. Past the limit
// it drops updates, and never sends them again, while it still answers requests
// and pings and the long-poll stays open. So the bot goes deaf in a busy chat
// and nothing looks wrong. A
// reconnect or a restart doesn't lift the limit. The phone says when it starts
// and ends (PUSH_THROTTLE_*), but that can be missed too, so there are two ways
// in: the alert, and a check on every beat that compares the phone's latest
// messages with what was pushed. Either one makes the connector ask for new
// messages every few seconds until pushes are back. Google's own web client and
// mautrix-gmessages (#223) poll during a limit too.

const (
	feedGrace       = 45 * time.Second // a newer message may still be on its way
	feedRemember    = time.Hour        // longer than catchUpWindow, the oldest message compared
	feedPollEvery   = 10 * time.Second
	feedPollLimited = 20 * time.Minute // after the phone says it limits pushes
	feedPollMissed  = 3 * time.Minute  // after each message that was never pushed
	feedPollEnded   = 30 * time.Second // after the limit ends, for the last ones dropped
	feedDeadAfter   = 20 * time.Minute // no push at all for this long, and messages missed: reconnect
)

// feedWatch remembers which messages the connector already knows about.
type feedWatch struct {
	mu          sync.Mutex
	known       map[string]time.Time // message ID -> when noted
	lastPush    time.Time
	reconnected time.Time
	pollUntil   time.Time // ask the phone for new messages until then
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

// poll asks for new messages every feedPollEvery for at least d more.
func (f *feedWatch) poll(now time.Time, d time.Duration) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if until := now.Add(d); until.After(f.pollUntil) {
		f.pollUntil = until
	}
}

// pollOnly is poll, but also shortens a longer one.
func (f *feedWatch) pollOnly(now time.Time, d time.Duration) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.pollUntil = now.Add(d)
}

func (f *feedWatch) polling(now time.Time) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return now.Before(f.pollUntil)
}

// missed returns the messages the phone has but never pushed, oldest first.
func (f *feedWatch) missed(now, started time.Time, msgs []*gmproto.Message) []*gmproto.Message {
	cutoff := now.Add(-catchUpWindow)
	if started.After(cutoff) {
		cutoff = started // older ones are the catch-up's job
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	grace := feedGrace
	if now.Before(f.pollUntil) {
		grace = 0 // it probably isn't coming; if it does, the "seen" set drops the second one
	}
	for id, at := range f.known {
		if now.Sub(at) > feedRemember {
			delete(f.known, id)
		}
	}
	var out []*gmproto.Message
	for _, m := range recentForCatchUp(msgs, cutoff) {
		done, _ := isDelivered(m.GetMessageStatus().GetStatus())
		_, known := f.known[m.GetMessageID()]
		if done && !known && now.Sub(time.UnixMicro(m.GetTimestamp())) >= grace {
			out = append(out, m)
		}
	}
	return out
}

// dead reports a feed with no push at all for so long that it isn't a limit,
// at most once per feedDeadAfter.
func (f *feedWatch) dead(now, started time.Time) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, at := range []time.Time{started, f.lastPush, f.reconnected} {
		if now.Sub(at) < feedDeadAfter {
			return false
		}
	}
	f.reconnected = now
	return true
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

// pushLimit notes the phone's own word on whether it is limiting pushes.
func (b *Bridge) pushLimit(alert gmproto.AlertType) {
	switch alert {
	case gmproto.AlertType_PUSH_THROTTLE_STARTED, gmproto.AlertType_PUSH_THROTTLING:
		b.log.Warn().Str("alert", alert.String()).Msg("the phone is limiting pushes; asking it for new messages instead")
		b.feed.poll(time.Now(), feedPollLimited)
	case gmproto.AlertType_PUSH_THROTTLE_ENDED:
		b.log.Info().Msg("the phone stopped limiting pushes")
		b.feed.pollOnly(time.Now(), feedPollEnded)
	}
}

// pollFeed runs checkFeed every feedPollEvery while pushes can't be trusted.
func (b *Bridge) pollFeed(ctx context.Context) {
	tick := time.NewTicker(feedPollEvery)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			if b.feed.polling(time.Now()) {
				b.checkFeed(ctx)
			}
		}
	}
}

// checkFeed forwards messages the phone has but never pushed. It runs on every
// beat, also when messages do come in: some before them can have been dropped.
func (b *Bridge) checkFeed(ctx context.Context) {
	if s, _ := b.state.Load().(string); s != "ok" || b.phoneDown.Load() != 0 || b.catchingUp.Load() {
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
	now := time.Now()
	b.log.Warn().Strs("message_ids", messageIDs(missed)).Msg("the phone has messages it never pushed; forwarding them")
	b.feed.note(now, messageIDs(missed)...)
	b.feed.poll(now, feedPollMissed)
	for _, m := range missed {
		b.processMessage(ctx, &libgm.WrappedMessage{Message: m}, false, 0)
	}
	if b.feed.dead(now, b.started) {
		b.log.Warn().Msg("no pushes at all for a long time; reconnecting")
		if err := b.reconnect(ctx); err != nil {
			b.log.Err(err).Msg("reconnect after a dead feed")
		}
	}
}
