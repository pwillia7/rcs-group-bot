package main

import (
	"context"
	"regexp"
	"time"

	"go.mau.fi/mautrix-gmessages/pkg/libgm"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
)

// The phone doesn't always send the update that says a photo's full size is
// ready (some of the owner's larger photos never got one within the 60 s
// wait, and the bot was left with a 75x49 preview). So while
// a photo waits, and for a while after its preview was forwarded, read the
// message again, and ask the phone for the full size, as mautrix's own bridge
// does for every photo it only has a thumbnail of. Re-reading alone
// rarely finds the full size.

// When to read it again, counted from when the wait began.
var chaseAt = []time.Duration{
	4 * time.Second, 10 * time.Second, 16 * time.Second, 28 * time.Second, 42 * time.Second, 55 * time.Second,
	90 * time.Second, 3 * time.Minute, 6 * time.Minute, 12 * time.Minute, 25 * time.Minute, 50 * time.Minute,
}

const chaseCount = 50 // latest messages read: a busy chat moves on quickly

// A 401 to this one request must not put the connector in need-cookies: the
// log watcher (retry.go) looks for these words. A real one shows up in the
// pings and the long-poll as well.
var http401 = regexp.MustCompile(`(?i)http 401`)

func quiet401(err error) string { return http401.ReplaceAllString(err.Error(), "status 401") }

// requestFullSize asks the phone to upload the full size of a message's photos
// that only have a preview. The answer is empty; the photo comes as an update
// to the message.
func (b *Bridge) requestFullSize(ctx context.Context, m *gmproto.Message) {
	_, _, parts := imageState(m.GetMessageInfo())
	for _, part := range parts {
		if part == "" {
			continue
		}
		if _, err := b.cli.GetFullSizeImage(ctx, m.GetMessageID(), part); err != nil {
			b.log.Warn().Str("error", quiet401(err)).Str("message_id", m.GetMessageID()).Msg("asking for a full-size photo failed")
		} else {
			b.log.Info().Str("message_id", m.GetMessageID()).Msg("asked the phone for the full-size photo")
		}
	}
}

func findMessage(msgs []*gmproto.Message, id string) *gmproto.Message {
	for _, m := range msgs {
		if m.GetMessageID() == id {
			return m
		}
	}
	return nil
}

// findComplete returns the message with this ID if all its media can now be downloaded.
func findComplete(msgs []*gmproto.Message, id string) *gmproto.Message {
	m := findMessage(msgs, id)
	if hasMedia, complete, _ := imageState(m.GetMessageInfo()); hasMedia && complete {
		return m
	}
	return nil
}

// stillWanted: the photo is parked, or only its preview has been forwarded.
func (b *Bridge) stillWanted(ctx context.Context, id string) bool {
	if _, parked := b.mediaWaits.Load(id); parked {
		return true
	}
	if preview, _ := b.store.Has(ctx, "thumb-sent", id); !preview {
		return false
	}
	upgraded, _ := b.store.Has(ctx, "thumb-upgraded", id)
	return !upgraded
}

func (b *Bridge) chaseMedia(ctx context.Context, convID, id string) {
	if b.cli == nil {
		return
	}
	start := time.Now()
	for i, at := range chaseAt {
		select {
		case <-ctx.Done():
			return
		case <-time.After(time.Until(start.Add(at))):
		}
		if !b.stillWanted(ctx, id) {
			return
		}
		if b.loggedOut.Load() {
			continue
		}
		resp, err := b.cli.FetchMessages(ctx, convID, chaseCount, nil)
		if err != nil {
			b.log.Warn().Err(err).Str("message_id", id).Msg("re-reading a photo message failed")
			continue
		}
		m := findComplete(resp.GetMessages(), id)
		b.log.Info().Str("message_id", id).Dur("after", at).Bool("full_size", m != nil).Msg("re-read a photo message")
		if m != nil {
			// Parked: forwards it. Already forwarded as a preview: replaces that.
			b.processMessage(ctx, &libgm.WrappedMessage{Message: m}, false, 0)
			return
		}
		// Every other time: an upload can take longer than the gap between two reads.
		if preview := findMessage(resp.GetMessages(), id); preview != nil && i%2 == 0 {
			b.requestFullSize(ctx, preview)
		}
	}
}
