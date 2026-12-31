package main

import (
	"context"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
)

// Replies. A reply carries only the ID of the message it answers, so the
// connector looks that message up on the phone and tells the agent who said
// what, and which stored picture or video it holds: "bot what's this" as a
// reply to an older photo is about that photo, not the newest one.

// ReplyRef is the message an inbound message replies to.
type ReplyRef struct {
	MessageID string `json:"messageId"`
	// Found: it was looked up. False when the phone didn't answer or it's too
	// far back.
	Found       bool     `json:"found"`
	Sender      string   `json:"sender,omitempty"`
	FromMe      bool     `json:"fromMe,omitempty"`  // sent from the owner's phone: the owner, or the bot
	FromBot     bool     `json:"fromBot,omitempty"` // known to be the bot's
	Text        string   `json:"text,omitempty"`
	Attachments []string `json:"attachments,omitempty"` // mime types
	MediaKeys   []string `json:"mediaKeys,omitempty"`   // where its photos (or a video's frame sheet) were stashed, if they were
	Timestamp   int64    `json:"timestamp,omitempty"`   // unix ms
}

const (
	replyLookupTimeout = 8 * time.Second
	replyLookupMax     = 300 // messages back from the newest
	replyMaxTextLen    = 600
)

// participantNames maps participant IDs to display names ("(owner)" on the phone's owner).
func participantNames(conv *gmproto.Conversation) map[string]string {
	names := map[string]string{}
	for _, p := range conv.GetParticipants() {
		name := p.GetFullName()
		if name == "" {
			name = p.GetFormattedNumber()
		}
		if p.GetIsMe() {
			name += " (owner)"
		}
		names[p.GetID().GetParticipantID()] = name
	}
	return names
}

type fetchPage func(ctx context.Context, cursor *gmproto.Cursor) (*gmproto.ListMessagesResponse, error)

// lookUpReply finds the message being replied to. It never fails the message:
// what couldn't be found is left out.
func (b *Bridge) lookUpReply(ctx context.Context, conv *gmproto.Conversation, id string) *ReplyRef {
	if id == "" {
		return nil
	}
	return b.findReply(ctx, conv, id, func(ctx context.Context, cursor *gmproto.Cursor) (*gmproto.ListMessagesResponse, error) {
		return b.cli.FetchMessages(ctx, conv.GetConversationID(), historyPageSize, cursor)
	})
}

func (b *Bridge) findReply(ctx context.Context, conv *gmproto.Conversation, id string, fetch fetchPage) *ReplyRef {
	ref := &ReplyRef{MessageID: id}
	ctx, cancel := context.WithTimeout(ctx, replyLookupTimeout)
	defer cancel()
	start, scanned := time.Now(), 0
	var cursor *gmproto.Cursor
	for scanned < replyLookupMax && !ref.Found {
		resp, err := fetch(ctx, cursor)
		if err != nil {
			b.log.Warn().Err(err).Str("message_id", id).Msg("look up replied-to message")
			break
		}
		for _, m := range resp.GetMessages() {
			if m.GetMessageID() == id {
				b.fillReply(ctx, ref, conv, m)
				break
			}
		}
		scanned += len(resp.GetMessages())
		cursor = resp.GetCursor()
		if cursor.GetLastItemID() == "" || len(resp.GetMessages()) == 0 {
			break
		}
	}
	b.log.Info().Str("message_id", id).Bool("found", ref.Found).
		Int("media", len(ref.Attachments)).Int("scanned", scanned).Dur("took", time.Since(start)).Msg("looked up replied-to message")
	return ref
}

func (b *Bridge) fillReply(ctx context.Context, ref *ReplyRef, conv *gmproto.Conversation, m *gmproto.Message) {
	var parts []string
	for i, info := range m.GetMessageInfo() {
		if c := info.GetMessageContent().GetContent(); c != "" {
			parts = append(parts, c)
		} else if media := info.GetMediaContent(); media != nil {
			ref.Attachments = append(ref.Attachments, media.GetMimeType())
			ref.MediaKeys = append(ref.MediaKeys, fmt.Sprintf("media:%s:%d", ref.MessageID, i))
		}
	}
	text := strings.TrimSpace(strings.Join(parts, "\n"))
	if marker, ok := b.cfg.botMarker(text); ok {
		ref.FromBot = true
		text = strings.TrimSpace(strings.TrimPrefix(text, marker))
	}
	if tmp := m.GetTmpID(); tmp != "" && !ref.FromBot {
		ref.FromBot, _ = b.store.Has(ctx, "sent", tmp)
	}
	if utf8.RuneCountInString(text) > replyMaxTextLen {
		text = string([]rune(text)[:replyMaxTextLen]) + "…"
	}
	ref.Found, ref.Text, ref.Timestamp = true, text, m.GetTimestamp()/1000
	ref.Sender = participantNames(conv)[m.GetParticipantID()]
	_, ref.FromMe = isDelivered(m.GetMessageStatus().GetStatus())
}
