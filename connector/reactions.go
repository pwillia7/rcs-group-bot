package main

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"time"

	"go.mau.fi/mautrix-gmessages/pkg/libgm"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
)

// Reactions arrive as updates to the message they're on (Message.reactions),
// not as events of their own. For the bot's own messages we keep the last set
// we saw and forward each reaction that's new, so the agent can see the group's
// feedback ("Sam reacted 👎 to your message ...").

const reactionsTTL = 14 * 24 * time.Hour

// reactionKeys returns the message's reactions as sorted "emoji|participantID" keys.
func reactionKeys(entries []*gmproto.ReactionEntry) []string {
	var out []string
	for _, r := range entries {
		emoji := r.GetData().GetUnicode()
		if emoji == "" {
			emoji = r.GetData().GetType().Unicode()
		}
		if emoji == "" {
			continue
		}
		for _, p := range r.GetParticipantIDs() {
			out = append(out, emoji+"|"+p)
		}
	}
	sort.Strings(out)
	return out
}

// newReactions returns the keys in cur that aren't in prev.
func newReactions(prev, cur []string) []string {
	seen := make(map[string]bool, len(prev))
	for _, k := range prev {
		seen[k] = true
	}
	var out []string
	for _, k := range cur {
		if !seen[k] {
			out = append(out, k)
		}
	}
	return out
}

// checkBotReactions forwards new reactions on one of the bot's own messages.
// It's a no-op for everyone else's messages.
func (b *Bridge) checkBotReactions(ctx context.Context, m *libgm.WrappedMessage, convID, body string) {
	ours := false
	if tmp := m.GetTmpID(); tmp != "" {
		ours, _ = b.store.Has(ctx, "sent", tmp)
	}
	marker, marked := b.cfg.botMarker(body)
	if !ours && !marked {
		return
	}
	cur := reactionKeys(m.GetReactions())
	key := "reactions:" + m.GetMessageID()
	var prev []string
	if raw, err := b.store.GetKey(ctx, key); err == nil && len(raw) > 0 {
		_ = json.Unmarshal(raw, &prev)
	}
	added := newReactions(prev, cur)
	if len(added) == 0 && len(cur) == len(prev) {
		return
	}
	data, _ := json.Marshal(cur)
	if err := b.store.SetKey(ctx, key, data, reactionsTTL); err != nil {
		b.log.Warn().Err(err).Msg("save reactions")
	}
	if len(added) == 0 {
		return // only removals
	}
	conv, err := b.conversation(ctx, convID)
	if err != nil {
		b.log.Warn().Err(err).Str("conversation_id", convID).Msg("get conversation for reaction")
		return
	}
	target := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(body), marker))
	for _, k := range added {
		emoji, pid, _ := strings.Cut(k, "|")
		sender := &Sender{ID: pid}
		for _, p := range conv.GetParticipants() {
			if p.GetID().GetParticipantID() == pid {
				sender.Name = p.GetFullName()
				if sender.Name == "" {
					sender.Name = p.GetFormattedNumber()
				}
				sender.IsMe = p.GetIsMe()
			}
		}
		evt := InboundEvent{
			Type:           "reaction",
			ConversationID: convID,
			IsGroup:        conv.GetIsGroupChat(),
			MessageID:      m.GetMessageID(),
			Sender:         sender,
			Reaction:       emoji,
			Text:           target,
			Attachments:    mediaTypes(m),
			Timestamp:      time.Now().UnixMilli(),
		}
		b.log.Info().Str("conversation_id", convID).Str("message_id", evt.MessageID).Str("reaction", emoji).Msg("forwarding reaction to a bot message")
		if err := b.postWebhook(ctx, evt); err != nil {
			b.log.Warn().Err(err).Msg("reaction webhook failed")
		}
	}
}

func messageText(m *libgm.WrappedMessage) string {
	var parts []string
	for _, info := range m.GetMessageInfo() {
		if mc := info.GetMessageContent(); mc != nil && mc.GetContent() != "" {
			parts = append(parts, mc.GetContent())
		}
	}
	return strings.Join(parts, "\n")
}

func mediaTypes(m *libgm.WrappedMessage) []string {
	var out []string
	for _, info := range m.GetMessageInfo() {
		if media := info.GetMediaContent(); media != nil {
			out = append(out, media.GetMimeType())
		}
	}
	return out
}

// reactionAction maps an outbox reaction's action to the request's.
func reactionAction(action string) (gmproto.SendReactionRequest_Action, error) {
	switch action {
	case "", "add":
		return gmproto.SendReactionRequest_ADD, nil
	case "switch":
		return gmproto.SendReactionRequest_SWITCH, nil
	case "remove":
		return gmproto.SendReactionRequest_REMOVE, nil
	}
	return 0, fmt.Errorf("%w: unknown reaction action %q", errPermanent, action)
}

// react puts the bot's reaction on a message (👀 seen, ⏳ waiting, 🎬 rendering:
// agent/lib/asks.ts), swaps it, or takes it off. Retried only briefly
// (reactionRetryMaxAge): a late reaction is worse than none.
func (b *Bridge) react(ctx context.Context, simPayload *gmproto.SIMPayload, item OutboxItem) error {
	if item.MessageID == "" || item.Emoji == "" {
		return fmt.Errorf("%w: reaction needs messageId and emoji", errPermanent)
	}
	action, err := reactionAction(item.Action)
	if err != nil {
		return err
	}
	resp, err := b.cli.SendReaction(ctx, &gmproto.SendReactionRequest{
		MessageID:    item.MessageID,
		ReactionData: gmproto.MakeReactionData(item.Emoji),
		Action:       action,
		SIMPayload:   simPayload,
	})
	if err != nil {
		return err
	}
	if !resp.GetSuccess() {
		return fmt.Errorf("reaction %s %s on %s: not accepted", item.Action, item.Emoji, item.MessageID)
	}
	b.log.Info().Str("conversation_id", item.ConversationID).Str("message_id", item.MessageID).Str("action", item.Action).Msg("reacted")
	return nil
}
