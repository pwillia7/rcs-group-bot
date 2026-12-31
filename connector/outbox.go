package main

// The outbox: what the agent wants sent, how it is retried, and how it goes out.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"go.mau.fi/mautrix-gmessages/pkg/libgm"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/util"
)

type OutboxItem struct {
	ID               string `json:"id"`
	Kind             string `json:"kind"` // "text" (default) | "typing" | "history" | "cookies" | "reaction"
	ConversationID   string `json:"conversationId"`
	Text             string `json:"text,omitempty"`
	ReplyToMessageID string `json:"replyToMessageId,omitempty"`
	MediaURL         string `json:"mediaUrl,omitempty"` // public https image/GIF/video to send as an attachment (Text becomes its caption)

	// reaction: the bot's reaction on MessageID ("add", "switch" = replace ours, "remove")
	MessageID string `json:"messageId,omitempty"`
	Emoji     string `json:"emoji,omitempty"`
	Action    string `json:"action,omitempty"`

	// history
	Count    int    `json:"count,omitempty"`
	Search   string `json:"search,omitempty"`
	Cursor   string `json:"cursor,omitempty"`
	ReplyKey string `json:"replyKey,omitempty"` // "rpc:<uuid>"; result is written to <prefix>:<replyKey>

	// cookies (from the desktop gm-cookies helper, via the agent's admin route)
	Cookies map[string]string `json:"cookies,omitempty"`
	Force   bool              `json:"force,omitempty"`
	// Refresh: the helper's routine renewal before Google's ~2 h cookie limit.
	// While healthy the cookies are swapped into the live session (no restart).
	Refresh bool `json:"refresh,omitempty"`

	// retry bookkeeping, set by the connector when a send fails
	Tries     int   `json:"tries,omitempty"`
	FirstFail int64 `json:"firstFail,omitempty"` // unix ms
	HeldAt    int64 `json:"heldAt,omitempty"`    // unix ms: first held because the phone was off (hold.go)
	TextSent  bool  `json:"textSent,omitempty"`  // the text part went out; only the attachment is left
}

// A failed send goes back on the outbox while the session recovers (cookie
// rotation: 401s until the desktop helper sends fresh ones, usually 1-2 min).
// Media links are presigned for an hour, so give up well before that.
const (
	outboxRetryMaxAge   = 40 * time.Minute
	outboxRetryMaxTries = 30
	// A reaction outlives a session hiccup (12-18: a cookie rotation lost a 👀),
	// but a late one is worse than none.
	reactionRetryMaxAge = 90 * time.Second
)

// errPermanent marks send failures that a retry won't fix.
var errPermanent = errors.New("permanent")

// retryable reports whether a failed item should go back on the outbox.
func retryable(item OutboxItem, err error) bool {
	switch item.Kind {
	case "", "text", "reaction":
	default:
		return false // typing is stale by then; history/cookies have their own callers
	}
	return !errors.Is(err, errPermanent)
}

func (b *Bridge) runOutbox(ctx context.Context) {
	// Two backoffs: a successful pop must not reset the send backoff, or a
	// requeued item is retried every 2 s and burns all outboxRetryMaxTries in
	// a minute, less than a cookie refresh takes (2026-12-11: a reply was
	// dropped 2 min before the session came back).
	var popBackoff, sendBackoff time.Duration
	// Items a stopped loop or a killed process left mid-send go first. Checked
	// again whenever the loop is idle: a cancelled blocking pop can stay open on
	// the Redis side for up to outboxWait and take an item pushed after this
	// loop started (2026-12-15: the old instance took a resend 4 s after it
	// shut down). Nothing of this loop is in flight while it is idle, and the
	// outbox-done marks stop a recovered item that did go out from repeating.
	recoverOrphans := func() {
		if n, err := b.store.RecoverOutbox(ctx); err != nil {
			b.log.Warn().Err(err).Msg("recover outbox")
		} else if n > 0 {
			b.log.Warn().Int("items", n).Msg("recovered outbox items left mid-send")
		}
	}
	recoverOrphans()
	b.anyHeld.Store(true)
	b.releaseHeld(ctx) // held before a restart; phoneDown starts at 0
	// The ack must reach Redis even when the loop is stopping.
	ack := func(raw []byte) {
		actx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer cancel()
		if err := b.store.AckOutbox(actx, raw); err != nil {
			b.log.Warn().Err(err).Msg("outbox ack")
		}
	}
	for ctx.Err() == nil {
		raw, err := b.store.PopOutbox(ctx, outboxWait)
		if err != nil {
			if ctx.Err() == nil {
				popBackoff = nextBackoff(popBackoff)
				b.log.Warn().Err(err).Dur("retry_in", popBackoff).Msg("outbox pop")
				select {
				case <-ctx.Done():
				case <-time.After(popBackoff):
				}
			}
			continue
		}
		popBackoff = 0
		if raw == nil {
			recoverOrphans() // one LMOVE a minute while idle
			b.releaseHeld(ctx)
			continue
		}
		if ctx.Err() != nil {
			// The blocking pop ignores cancellation, so a loop that is stopping can
			// still be handed an item, by then the new instance's to send.
			pctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
			err := b.store.PushOutbox(pctx, raw)
			cancel()
			if err != nil {
				b.log.Warn().Err(err).Msg("stopping; item left for recovery")
				return // still on the processing list (RecoverOutbox)
			}
			ack(raw)
			b.log.Info().Msg("stopping; put an outbox item back for the next instance")
			return
		}
		var item OutboxItem
		if err := json.Unmarshal(raw, &item); err != nil {
			b.log.Warn().Err(err).Msg("bad outbox item")
			ack(raw)
			continue
		}
		if heldTooLong(item) {
			b.log.Error().Str("id", item.ID).Msg("held too long; dropping outbox item")
			ack(raw)
			continue
		}
		if b.phoneDown.Load() != 0 && holdable(item) {
			err = errPhoneDown
		} else {
			err = b.deliver(ctx, &item)
		}
		if waitsForPhone(err) && holdable(item) && b.hold(ctx, item) {
			ack(raw)
			b.releaseHeld(ctx) // the phone may have come back just before the hold
			continue
		}
		if err != nil {
			b.log.Err(err).Str("id", item.ID).Str("conversation_id", item.ConversationID).Int("tries", item.Tries+1).Msg("send failed")
			requeued := b.requeue(ctx, item, err)
			if notice := failureNotice(item, err); notice != nil && !requeued {
				if nerr := b.deliver(ctx, notice); nerr != nil {
					b.log.Warn().Err(nerr).Str("id", item.ID).Msg("failure notice not sent")
				}
			}
			ack(raw) // after the requeue, so the item is always on one list or the other
			if requeued {
				// Everything else fails too while the session is down: pause the loop
				// instead of spinning on the same item.
				sendBackoff = nextBackoff(sendBackoff)
				select {
				case <-ctx.Done():
				case <-time.After(sendBackoff):
				}
			}
		} else {
			ack(raw)
			sendBackoff = 0
		}
	}
}

// requeue puts a failed item back at the end of the outbox (in Redis, so it
// survives the restart a cookie refresh triggers). Returns false if dropped.
func (b *Bridge) requeue(ctx context.Context, item OutboxItem, err error) bool {
	if !retryable(item, err) {
		return false
	}
	// Still requeue when the loop is stopping: the item is already off the list.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	now := time.Now().UnixMilli()
	if item.FirstFail == 0 {
		item.FirstFail = now
	}
	item.Tries++
	age := time.Duration(now-item.FirstFail) * time.Millisecond
	maxAge := outboxRetryMaxAge
	if item.Kind == "reaction" {
		maxAge = reactionRetryMaxAge
	}
	if item.Tries >= outboxRetryMaxTries || age > maxAge {
		b.log.Error().Str("id", item.ID).Int("tries", item.Tries).Dur("age", age).Msg("giving up on outbox item")
		return false
	}
	if item.ID != "" {
		_ = b.store.Forget(ctx, "outbox-done", item.ID) // or the retry is skipped as a duplicate
	}
	raw, mErr := json.Marshal(item)
	if mErr == nil {
		mErr = b.store.PushOutbox(ctx, raw)
	}
	if mErr != nil {
		b.log.Err(mErr).Str("id", item.ID).Msg("requeue outbox item")
		return false
	}
	b.log.Warn().Str("id", item.ID).Int("tries", item.Tries).Msg("outbox item queued for retry")
	return true
}

// deliver sends one outbox item. It may clear item.Text once the text part is
// sent, so a retry of a failed attachment doesn't repeat it.
func (b *Bridge) deliver(ctx context.Context, item *OutboxItem) error {
	if item.Kind == "cookies" {
		return b.applyCookies(ctx, *item)
	}
	if b.cli == nil || b.loggedOut.Load() {
		return errors.New("not connected (waiting for fresh cookies)")
	}
	if !b.allowed(item.ConversationID) {
		return fmt.Errorf("%w: refusing to send to non-allowlisted conversation", errPermanent)
	}
	if item.ID != "" {
		first, err := b.store.FirstSeen(ctx, "outbox-done", item.ID, 24*time.Hour)
		if err != nil {
			// Not "already sent": that once dropped a video, unlogged.
			return fmt.Errorf("check for a repeat: %w", err)
		}
		if !first {
			return nil // duplicate delivery of the same outbox item
		}
	}
	conv, err := b.conversation(ctx, item.ConversationID)
	if err != nil {
		return err
	}
	if !b.lineAllows(conv) {
		return fmt.Errorf("%w: conversation is not on the configured line", errPermanent)
	}
	if item.Kind == "history" {
		return b.handleHistory(ctx, conv, *item)
	}
	simPayload := conv.GetSimCard().GetSIMData().GetSIMPayload()
	if item.Kind == "typing" {
		return b.cli.SetTyping(ctx, item.ConversationID, simPayload)
	}
	if item.Kind == "reaction" {
		return b.react(ctx, simPayload, *item)
	}
	text := strings.TrimSpace(item.Text)
	var media *gmproto.MessageInfo
	if item.MediaURL != "" {
		// Download/upload first so a bad URL doesn't leave a lone marker in the chat.
		load := b.mediaFn
		if load == nil {
			load = b.mediaInfo
		}
		if media, err = load(ctx, item.MediaURL); err != nil {
			return err
		}
		if text == "" && !item.TextSent {
			// A bare attachment would look like the owner sent it; mark it first.
			text = b.cfg.BotMarker
		}
	}
	if text != "" {
		if _, marked := b.cfg.botMarker(text); b.cfg.BotPrefix != "" && !marked {
			text = b.cfg.BotPrefix + text
		}
		if err := b.send(ctx, conv, simPayload, item.ConversationID, item.ReplyToMessageID, &gmproto.MessageInfo{
			Data: &gmproto.MessageInfo_MessageContent{MessageContent: &gmproto.MessageContent{Content: text}},
		}); err != nil {
			return err
		}
		item.Text, item.TextSent = "", true
	}
	if media != nil {
		if b.phoneDown.Load() != 0 {
			return errPhoneDown // the text part is waiting at Google; the attachment waits here
		}
		// The attachment goes in its own message, like Messages for Web / mautrix
		// send it. Sharing a payload with text, the phone dropped the GIF.
		if err := b.send(ctx, conv, simPayload, item.ConversationID, "", media); err != nil {
			return fmt.Errorf("send media: %w", err)
		}
	}
	return nil
}

// send posts one message (one MessageInfo) and records its tmp ID for echo suppression.
func (b *Bridge) send(ctx context.Context, conv *gmproto.Conversation, simPayload *gmproto.SIMPayload, convID, replyTo string, info *gmproto.MessageInfo) error {
	tmpID := util.GenerateTmpID()
	_, _ = b.store.FirstSeen(ctx, "sent", tmpID, 24*time.Hour)
	req := &gmproto.SendMessageRequest{
		ConversationID: convID,
		MessagePayload: &gmproto.MessagePayload{
			TmpID:          tmpID,
			ConversationID: convID,
			ParticipantID:  conv.GetDefaultOutgoingID(),
			TmpID2:         tmpID,
			MessageInfo:    []*gmproto.MessageInfo{info},
		},
		SIMPayload: simPayload,
		TmpID:      tmpID,
	}
	if replyTo != "" {
		req.Reply = &gmproto.ReplyPayload{MessageID: replyTo}
	}
	sendMessage := b.sendFn
	if sendMessage == nil {
		sendMessage = b.cli.SendMessage
	}
	resp, err := sendMessage(ctx, req)
	if acceptedUnanswered(err) {
		// Google has it and hands it to the phone when it's back: sending it
		// again would post it twice.
		if errors.Is(err, libgm.ErrPhoneNotResponding) {
			b.markPhoneDown()
		}
		b.log.Warn().Err(err).Str("conversation_id", convID).Str("tmp_id", tmpID).Bool("media", info.GetMediaContent() != nil).Msg("sent, but the phone hasn't answered; not resending")
		return nil
	}
	if err != nil {
		return err
	}
	if resp.GetStatus() != gmproto.SendMessageResponse_SUCCESS {
		return fmt.Errorf("send status %s", resp.GetStatus())
	}
	b.log.Info().Str("conversation_id", convID).Str("tmp_id", tmpID).Bool("media", info.GetMediaContent() != nil).Msg("sent")
	return nil
}
