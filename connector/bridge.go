package main

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/rs/zerolog"
	"go.mau.fi/mautrix-gmessages/pkg/libgm"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/events"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
)

// ---- wire types (connector <-> agent) -------------------------------------

type Sender struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Number string `json:"number,omitempty"`
	IsMe   bool   `json:"isMe"`
}

type InboundEvent struct {
	Type             string     `json:"type"` // "message" | "alert"
	ConversationID   string     `json:"conversationId,omitempty"`
	ConversationName string     `json:"conversationName,omitempty"`
	IsGroup          bool       `json:"isGroup,omitempty"`
	MessageID        string     `json:"messageId,omitempty"`
	Sender           *Sender    `json:"sender,omitempty"`
	Text             string     `json:"text,omitempty"`
	Attachments      []string   `json:"attachments,omitempty"` // mime types of all media in the message
	Media            []MediaRef `json:"media,omitempty"`       // images stashed in Redis for the agent (and posted videos' frame sheets)
	ReplyToMessageID string     `json:"replyToMessageId,omitempty"`
	ReplyTo          *ReplyRef  `json:"replyTo,omitempty"` // that message, looked up (replies.go)
	Participants     []string   `json:"participants,omitempty"`
	Timestamp        int64      `json:"timestamp,omitempty"` // unix ms
	Alert            string     `json:"alert,omitempty"`
	Reaction         string     `json:"reaction,omitempty"` // type "reaction": the emoji; Text is the bot message it's on
}

// ---- bridge ---------------------------------------------------------------

type Bridge struct {
	cfg   Config
	store Store
	log   zerolog.Logger
	cli   *libgm.Client
	http  *http.Client

	convs      sync.Map    // conversationID -> *gmproto.Conversation
	catchingUp atomic.Bool // a post-reconnect catch-up is scheduled or running
	mediaWaits sync.Map    // messageID -> *libgm.WrappedMessage (latest version, waiting for full-size media)
	sims       atomic.Pointer[[]*gmproto.SIMCard]
	ready      atomic.Bool
	loggedOut  atomic.Bool
	lastEvent  atomic.Int64
	state      atomic.Value // string: ok | need-cookies | pairing
	phoneDown  atomic.Int64 // unix seconds when the phone stopped responding; 0 = fine
	anyHeld    atomic.Bool  // outbox items may be waiting for the phone (hold.go)

	started      time.Time
	feed         feedWatch   // notices a phone that stopped pushing messages (feedcheck.go)
	checkingFeed atomic.Bool // checkFeed is running

	// Stand-ins for the Google calls in tests; nil = the real ones.
	latestFn    func(ctx context.Context, convID string) ([]*gmproto.Message, error)
	reconnectFn func(context.Context) error
	sendFn      func(context.Context, *gmproto.SendMessageRequest) (*gmproto.SendMessageResponse, error)
	mediaFn     func(ctx context.Context, url string) (*gmproto.MessageInfo, error)
	authTrip    atomic.Bool // a 401 already put us in need-cookies this process
	draining    atomic.Bool // retryPending is running
	alerted     sync.Map    // alert dedupKey -> time.Time it may next be sent
	restart     chan string
}

// webhookTimeout bounds one POST to the agent's /gm/events. It must outlast
// the channel's longest request: for "bot what's this" it watches up to 8 s
// for a photo to start uploading, then waits up to 62 s while the connector
// fetches it (agent/lib/photo-wait.ts), plus a few seconds of setup. At the
// old 60 s the connector timed out and retried while the first request was
// still running; the agent now answers such a retry with 503 (in progress),
// but the retry is wasted work. Alerts (ops.go) set their own 8 s deadline.
const webhookTimeout = 120 * time.Second

func NewBridge(cfg Config, store Store, log zerolog.Logger) *Bridge {
	b := &Bridge{cfg: cfg, store: store, log: log, http: &http.Client{Timeout: webhookTimeout}, restart: make(chan string, 1), started: time.Now()}
	b.state.Store("starting")
	return b
}

func (b *Bridge) saveSession(ctx context.Context) {
	if b.cli == nil || b.cli.AuthData == nil {
		return
	}
	data, err := json.Marshal(b.cli.AuthData)
	if err != nil {
		b.log.Err(err).Msg("marshal session")
		return
	}
	if err := b.store.SaveSession(ctx, data); err != nil {
		b.log.Err(err).Msg("save session")
	}
}

func (b *Bridge) handleEvent(ctx context.Context, raw any) {
	b.lastEvent.Store(time.Now().Unix())
	switch evt := raw.(type) {
	case *events.ClientReady:
		for _, c := range evt.Conversations {
			b.convs.Store(c.GetConversationID(), c)
		}
		b.ready.Store(true)
		b.log.Info().Int("conversations", len(evt.Conversations)).Msg("client ready")
		go b.refreshConversations(ctx)
	case *gmproto.Conversation:
		b.phoneUp(ctx)
		b.convs.Store(evt.GetConversationID(), evt)
	case *libgm.WrappedMessage:
		b.phoneUp(ctx)
		if !evt.IsOld { // a replayed one is dropped; the catch-up has to bring it
			b.feed.pushed(time.Now(), evt.GetMessageID())
		}
		go b.handleMessage(ctx, evt)
	case *gmproto.Settings:
		b.phoneUp(ctx) // what nudgePhone's request brings back
		sims := evt.GetSIMCards()
		b.sims.Store(&sims)
		for _, s := range sims {
			b.log.Info().
				Str("sim_participant_id", s.GetSIMParticipant().GetID()).
				Str("carrier", s.GetSIMData().GetCarrierName()).
				Bool("rcs", s.GetRCSChats().GetEnabled()).
				Msg("SIM")
		}
	case *events.AuthTokenRefreshed, *events.PairSuccessful:
		go b.saveSession(ctx)
	case *gmproto.UserAlertEvent:
		b.log.Info().Str("alert", evt.GetAlertType().String()).Msg("phone alert")
		b.pushLimit(evt.GetAlertType())
		switch evt.GetAlertType() {
		case gmproto.AlertType_BROWSER_INACTIVE, gmproto.AlertType_BROWSER_INACTIVE_FROM_TIMEOUT,
			gmproto.AlertType_BROWSER_INACTIVE_FROM_INACTIVITY:
			b.log.Warn().Str("alert", evt.GetAlertType().String()).Msg("session became inactive; reclaiming")
			go b.reclaimActive(ctx)
		case gmproto.AlertType_MOBILE_BATTERY_LOW:
			b.notify(ctx, "battery", 6*time.Hour, 3, "bot: phone battery low", "The bot stops working if the phone dies.")
		}
	case *events.PhoneNotResponding:
		b.log.Warn().Msg("phone not responding")
		b.markPhoneDown()
	case *events.PhoneRespondingAgain:
		b.log.Info().Msg("phone responding again")
		b.phoneUp(ctx)
	case *events.ListenTemporaryError:
		b.log.Warn().Err(evt.Error).Msg("long-poll temporary error")
	case *events.ListenRecovered:
		b.log.Info().Msg("long-poll recovered")
		b.scheduleCatchUp(ctx)
	case *events.ListenFatalError:
		b.loggedOut.Store(true)
		b.markNeedsCookies(ctx, "long-poll fatal error: "+evt.Error.Error())
	case *events.GaiaLoggedOut:
		b.loggedOut.Store(true)
		b.markNeedsCookies(ctx, "Google account session logged out")
	case *gmproto.RevokePairData:
		b.loggedOut.Store(true)
		b.markNeedsCookies(ctx, "pairing revoked from the phone")
	default:
		b.log.Debug().Type("event", raw).Msg("unhandled event")
	}
}

func (b *Bridge) reclaimActive(ctx context.Context) {
	for _, d := range []time.Duration{5 * time.Second, 15 * time.Second, 60 * time.Second} {
		time.Sleep(d)
		if err := b.cli.SetActiveSession(ctx); err != nil {
			b.log.Warn().Err(err).Msg("set active failed")
			continue
		}
		b.log.Info().Msg("reclaimed active session")
		return
	}
}

func (b *Bridge) refreshConversations(ctx context.Context) {
	resp, err := b.cli.ListConversations(ctx, &gmproto.ListConversationsRequest{
		Count:  100,
		Folder: gmproto.ListConversationsRequest_INBOX,
	})
	if err != nil {
		b.log.Warn().Err(err).Msg("list conversations")
		return
	}
	for _, c := range resp.GetConversations() {
		b.convs.Store(c.GetConversationID(), c)
	}
}

func (b *Bridge) conversation(ctx context.Context, id string) (*gmproto.Conversation, error) {
	if v, ok := b.convs.Load(id); ok {
		return v.(*gmproto.Conversation), nil
	}
	c, err := b.cli.GetConversation(ctx, id)
	if err != nil {
		return nil, err
	}
	b.convs.Store(id, c)
	return c, nil
}

func (b *Bridge) allowed(convID string) bool {
	_, ok := b.cfg.AllowedConversations[convID]
	return ok
}

// lineAllows enforces the configured line mode on a conversation.
func (b *Bridge) lineAllows(c *gmproto.Conversation) bool {
	if b.cfg.LineMode != "sim" {
		return true
	}
	return c.GetSimCard().GetSIMParticipant().GetID() == b.cfg.LineSIMParticipant ||
		c.GetDefaultOutgoingID() == b.cfg.LineSIMParticipant
}

func isDelivered(s gmproto.MessageStatusType) (ok bool, outgoing bool) {
	switch s {
	case gmproto.MessageStatusType_INCOMING_COMPLETE, gmproto.MessageStatusType_INCOMING_DELIVERED,
		gmproto.MessageStatusType_INCOMING_DISPLAYED:
		return true, false
	case gmproto.MessageStatusType_OUTGOING_COMPLETE, gmproto.MessageStatusType_OUTGOING_DELIVERED,
		gmproto.MessageStatusType_OUTGOING_DISPLAYED:
		return true, true
	}
	return false, false
}

// waitForMedia parks a photo message whose full-size image isn't available yet.
// The phone sends an update for the same message ID once it is; if none comes
// within mediaWaitMax (mediaWaitMaxOutgoing for the owner's own photos, still
// uploading from the phone), the latest version is forwarded anyway.
func (b *Bridge) waitForMedia(ctx context.Context, m *libgm.WrappedMessage, thumbOnly []string, outgoing bool) {
	id := m.GetMessageID()
	_, waiting := b.mediaWaits.Swap(id, m)
	wait := mediaWaitMax
	if outgoing {
		// The phone usually sends it when the upload finishes; chaseMedia asks
		// for it if not.
		thumbOnly, wait = nil, mediaWaitMaxOutgoing
	}
	for _, part := range thumbOnly {
		if first, _ := b.store.FirstSeen(ctx, "fullsize-req", id+":"+part, time.Hour); first {
			if _, err := b.cli.GetFullSizeImage(ctx, id, part); err != nil {
				b.log.Warn().Err(err).Str("message_id", id).Msg("request full-size image")
			}
		}
	}
	if waiting {
		return
	}
	b.log.Info().Str("message_id", id).Int("thumbnail_only", len(thumbOnly)).Msg("waiting for full-size media")
	go b.chaseMedia(ctx, m.GetConversationID(), id)
	time.AfterFunc(wait, func() {
		if latest, ok := b.mediaWaits.LoadAndDelete(id); ok {
			b.log.Warn().Str("message_id", id).Msg("full-size media never arrived; forwarding what we have")
			b.processMessage(ctx, latest.(*libgm.WrappedMessage), true, 0)
		}
	})
}

// upgradeThumbnails: a photo was forwarded before its full-size image arrived
// (waitForMedia gave up); now it has, so store it under the same media keys
// the agent already has. Pictures are read from those keys, so later edits get
// the full size.
func (b *Bridge) upgradeThumbnails(ctx context.Context, m *libgm.WrappedMessage) {
	id := m.GetMessageID()
	if pending, _ := b.store.Has(ctx, "thumb-sent", id); !pending {
		return
	}
	if first, _ := b.store.FirstSeen(ctx, "thumb-upgraded", id, thumbUpgradeTTL); !first {
		return
	}
	refs := b.stashImages(ctx, id, m.GetMessageInfo())
	b.log.Info().Str("message_id", id).Int("images", len(refs)).Msg("full-size media arrived late; replaced the thumbnail")
}

func (b *Bridge) handleMessage(ctx context.Context, m *libgm.WrappedMessage) {
	b.processMessage(ctx, m, false, 0)
}

// processMessage forwards an allowlisted message. force skips waiting for
// full-size media (used by the waitForMedia fallback).
//
// tries > 0 means this is a retry from the pending queue. If the message
// can't be forwarded (conversation lookup or webhook failed), it's un-marked
// as seen and queued for retry instead of being dropped.
func (b *Bridge) processMessage(ctx context.Context, m *libgm.WrappedMessage, force bool, tries int) {
	if m.IsOld {
		return
	}
	convID := m.GetConversationID()
	// Privacy gate: nothing about non-allowlisted conversations leaves this
	// function — not even to logs beyond the ID.
	if !b.allowed(convID) {
		b.log.Debug().Str("conversation_id", convID).Msg("ignoring message in non-allowlisted conversation")
		return
	}
	// Reactions on the bot's messages come as updates to those messages.
	b.checkBotReactions(ctx, m, convID, messageText(m))
	// Our own sends: log their status transitions (so a send the phone later
	// fails is visible) and stop here — they're never forwarded.
	if tmp := m.GetTmpID(); tmp != "" {
		if sent, _ := b.store.Has(ctx, "sent", tmp); sent {
			media := 0
			for _, info := range m.GetMessageInfo() {
				if info.GetMediaContent() != nil {
					media++
				}
			}
			b.log.Info().Str("tmp_id", tmp).Str("message_id", m.GetMessageID()).
				Str("status", m.GetMessageStatus().GetStatus().String()).
				Str("status_text", m.GetMessageStatus().GetStatusText()).
				Int("media", media).Msg("own send status")
			return
		}
	}
	// Photos: tell the agent one is on its way as early as possible (it waits
	// briefly for a photo sent together with a "bot ..." text).
	hasImage, mediaComplete, thumbOnly := imageState(m.GetMessageInfo())
	if hasImage {
		if seen, _ := b.store.Has(ctx, "seen", m.GetMessageID()); seen {
			if mediaComplete {
				b.upgradeThumbnails(ctx, m)
			}
			return
		}
		b.setPhotoPending(ctx, convID, true)
	}
	ok, outgoing := isDelivered(m.GetMessageStatus().GetStatus())
	if !ok {
		return
	}
	var text strings.Builder
	var attachments []string
	for _, info := range m.GetMessageInfo() {
		if mc := info.GetMessageContent(); mc != nil && mc.GetContent() != "" {
			if text.Len() > 0 {
				text.WriteString("\n")
			}
			text.WriteString(mc.GetContent())
		}
		if media := info.GetMediaContent(); media != nil {
			attachments = append(attachments, media.GetMimeType())
		}
	}
	body := text.String()

	// Echo suppression: our own sends (by tmp ID) and anything bot-prefixed.
	if tmp := m.GetTmpID(); tmp != "" {
		if sent, _ := b.store.Has(ctx, "sent", tmp); sent {
			return
		}
	}
	if _, ok := b.cfg.botMarker(body); ok {
		return
	}
	// Photos: hold the message until its full-size image is available (or we
	// give up waiting), instead of forwarding a thumbnail or nothing and then
	// dropping the later update as a duplicate.
	if hasImage && !mediaComplete && !force {
		b.waitForMedia(ctx, m, thumbOnly, outgoing)
		return
	}
	if first, err := b.store.FirstSeen(ctx, "seen", m.GetMessageID(), 14*24*time.Hour); err != nil || !first {
		return
	}
	b.mediaWaits.Delete(m.GetMessageID())

	conv, err := b.conversation(ctx, convID)
	if err != nil {
		b.log.Warn().Err(err).Str("conversation_id", convID).Msg("get conversation")
		b.deferMessage(ctx, m, tries, "get conversation: "+err.Error())
		return
	}
	if !b.lineAllows(conv) {
		return
	}
	sender := &Sender{ID: m.GetParticipantID(), IsMe: outgoing}
	var participants []string
	for _, p := range conv.GetParticipants() {
		name := p.GetFullName()
		if name == "" {
			name = p.GetFormattedNumber()
		}
		if p.GetID().GetParticipantID() == m.GetParticipantID() {
			sender.Name, sender.Number = name, p.GetFormattedNumber()
			sender.IsMe = sender.IsMe || p.GetIsMe()
		}
		if p.GetIsMe() {
			name += " (owner)"
		}
		participants = append(participants, name)
	}
	if sender.Name == "" && m.GetSenderParticipant() != nil {
		sender.Name = m.GetSenderParticipant().GetFullName()
	}

	var media []MediaRef
	if len(attachments) > 0 {
		media = b.stashImages(ctx, m.GetMessageID(), m.GetMessageInfo())
		media = append(media, b.stashVideos(ctx, m.GetMessageID(), m.GetMessageInfo())...)
		defer b.setPhotoPending(ctx, convID, false) // after the webhook has the photo
		if hasImage && !mediaComplete {
			// Forwarded a thumbnail (or nothing): swap in the full size if it comes.
			_, _ = b.store.FirstSeen(ctx, "thumb-sent", m.GetMessageID(), thumbUpgradeTTL)
		}
	}
	evt := InboundEvent{
		Type:             "message",
		ConversationID:   convID,
		ConversationName: conv.GetName(),
		IsGroup:          conv.GetIsGroupChat(),
		MessageID:        m.GetMessageID(),
		Sender:           sender,
		Text:             body,
		Attachments:      attachments,
		Media:            media,
		ReplyToMessageID: m.GetReplyMessage().GetMessageID(),
		ReplyTo:          b.lookUpReply(ctx, conv, m.GetReplyMessage().GetMessageID()),
		Participants:     participants,
		Timestamp:        m.GetTimestamp() / 1000,
	}
	b.log.Info().Str("conversation_id", convID).Str("message_id", evt.MessageID).Bool("from_me", sender.IsMe).Msg("forwarding message")
	if err := b.postWebhook(ctx, evt); err != nil {
		b.log.Err(err).Str("message_id", evt.MessageID).Msg("webhook delivery failed")
		b.deferMessage(ctx, m, tries, "webhook: "+err.Error())
	}
}

func (b *Bridge) postWebhook(ctx context.Context, evt InboundEvent) error {
	if b.cfg.WebhookURL == "" {
		b.log.Info().Interface("event", evt).Msg("(no WEBHOOK_URL) event")
		return nil
	}
	body, _ := json.Marshal(evt)
	var lastErr error
	for attempt := 0; attempt < 5; attempt++ {
		if attempt > 0 {
			time.Sleep(time.Duration(1<<attempt) * time.Second)
		}
		ts := strconv.FormatInt(time.Now().Unix(), 10)
		mac := hmac.New(sha256.New, []byte(b.cfg.WebhookSecret))
		mac.Write([]byte(ts + "." + string(body)))
		req, _ := http.NewRequestWithContext(ctx, http.MethodPost, b.cfg.WebhookURL, bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-GM-Timestamp", ts)
		req.Header.Set("X-GM-Signature", hex.EncodeToString(mac.Sum(nil)))
		if b.cfg.WebhookBypass != "" {
			req.Header.Set("x-vercel-protection-bypass", b.cfg.WebhookBypass)
		}
		resp, err := b.http.Do(req)
		if err != nil {
			lastErr = err
			continue
		}
		resp.Body.Close()
		if resp.StatusCode < 300 {
			return nil
		}
		lastErr = fmt.Errorf("webhook status %d", resp.StatusCode)
		if resp.StatusCode < 500 && resp.StatusCode != 429 {
			return lastErr
		}
	}
	return lastErr
}
