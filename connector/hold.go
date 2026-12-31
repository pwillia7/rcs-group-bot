package main

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"go.mau.fi/mautrix-gmessages/pkg/libgm"
)

// While the phone is off, Google accepts a send and keeps it for the phone, but
// libgm reports "phone did not respond" after 60 s. Taking that for a failure
// once posted a video's lone 🦙 16 times: one per retry, all delivered when the phone came back. So a send like that counts as sent, and everything
// after it is held here until the phone answers again.

// Held longer than this, a message is too old to post. Media links
// (agent/lib/post-picture.ts) are valid a little longer.
const holdMaxAge = 6 * time.Hour

var errPhoneDown = errors.New("phone not responding; holding")

// acceptedUnanswered reports whether a send reached Google but the phone's
// answer never came. libgm only waits for an answer once Google has accepted
// the request, so both errors mean the phone will still get it.
func acceptedUnanswered(err error) bool {
	return errors.Is(err, libgm.ErrPhoneNotResponding) || errors.Is(err, libgm.ErrConnectionClosed)
}

// waitsForPhone reports whether an item failed only because the phone is off.
func waitsForPhone(err error) bool {
	return errors.Is(err, errPhoneDown) || errors.Is(err, libgm.ErrPhoneNotResponding)
}

// holdable: messages. Reactions and typing are worthless late, cookies don't
// need the phone, and history has a caller waiting.
func holdable(item OutboxItem) bool { return item.Kind == "" || item.Kind == "text" }

// heldTooLong: the phone was off so long that posting this now would be odd.
func heldTooLong(item OutboxItem) bool {
	return item.HeldAt != 0 && time.Since(time.UnixMilli(item.HeldAt)) > holdMaxAge
}

func (b *Bridge) markPhoneDown() { b.phoneDown.CompareAndSwap(0, time.Now().Unix()) }

// phoneUp: the phone answered or sent something.
func (b *Bridge) phoneUp(ctx context.Context) {
	if b.phoneDown.Swap(0) != 0 {
		go b.releaseHeld(ctx)
	}
}

// hold sets an item aside until the phone is back. False if that failed, and
// the caller retries it the usual way.
func (b *Bridge) hold(ctx context.Context, item OutboxItem) bool {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	if item.HeldAt == 0 {
		item.HeldAt = time.Now().UnixMilli()
	}
	item.Tries, item.FirstFail = 0, 0 // the wait isn't a failed try
	if item.ID != "" {
		_ = b.store.Forget(ctx, "outbox-done", item.ID) // or it is skipped as a duplicate once released
	}
	raw, err := json.Marshal(item)
	if err == nil {
		err = b.store.HoldOutbox(ctx, raw)
	}
	if err != nil {
		b.log.Err(err).Str("id", item.ID).Msg("hold outbox item")
		return false
	}
	b.anyHeld.Store(true)
	b.log.Warn().Str("id", item.ID).Msg("phone is off; outbox item held")
	return true
}

// releaseHeld puts held items back on the outbox, unless the phone is still off.
func (b *Bridge) releaseHeld(ctx context.Context) {
	// The flag saves a Redis command on every idle minute.
	if b.phoneDown.Load() != 0 || !b.anyHeld.CompareAndSwap(true, false) {
		return
	}
	n, err := b.store.ReleaseOutbox(ctx)
	if err != nil {
		b.anyHeld.Store(true) // tried again when the loop is next idle
		b.log.Warn().Err(err).Msg("release held outbox items")
	}
	if n > 0 {
		b.log.Info().Int("items", n).Msg("released held outbox items")
	}
}
