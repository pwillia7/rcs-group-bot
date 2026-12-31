package main

import (
	"testing"
	"time"

	"github.com/rs/zerolog"
)

// The agent's channel may hold a webhook for its photo wait (8 s watch + 62 s
// fetch, agent/lib/photo-wait.ts) plus setup; the client must not give up first.
func TestWebhookTimeoutOutlastsPhotoWait(t *testing.T) {
	const channelWorstCase = 8*time.Second + 62*time.Second + 15*time.Second
	if webhookTimeout <= channelWorstCase {
		t.Fatalf("webhookTimeout %v <= channel worst case %v", webhookTimeout, channelWorstCase)
	}
	b := NewBridge(Config{}, nil, zerolog.Nop())
	if b.http.Timeout != webhookTimeout {
		t.Fatalf("bridge client timeout %v, want %v", b.http.Timeout, webhookTimeout)
	}
}
