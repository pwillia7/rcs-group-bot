package main

import (
	"context"
	"errors"
	"testing"

	"github.com/rs/zerolog"
)

var goodCookies = map[string]string{"SID": "a", "HSID": "b", "SSID": "c", "OSID": "d", "APISID": "e", "SAPISID": "f"}

// A routine refresh while healthy never restarts the connector: it swaps the
// cookies in place, and anything that stops the swap is permanent (the helper
// tries again on its next check) and leaves the session alone.
func TestRefreshWhileHealthyIsInPlace(t *testing.T) {
	ctx := context.Background()
	store, err := newLocalStore(t.TempDir(), nil)
	if err != nil {
		t.Fatal(err)
	}
	b := &Bridge{store: store, log: zerolog.Nop(), restart: make(chan string, 1)}
	b.state.Store("ok")

	err = b.applyCookies(ctx, OutboxItem{Kind: "cookies", Cookies: goodCookies, Refresh: true})
	if !errors.Is(err, errPermanent) {
		t.Fatalf("no live session: err = %v, want permanent", err)
	}
	err = b.applyCookies(ctx, OutboxItem{Kind: "cookies", Cookies: map[string]string{"SID": "a"}, Refresh: true})
	if !errors.Is(err, errPermanent) {
		t.Fatalf("missing cookies: err = %v, want permanent", err)
	}
	select {
	case r := <-b.restart:
		t.Fatalf("refresh asked for a restart (%s)", r)
	default:
	}
	if v, _ := store.GetKey(ctx, cookiesAtKey); v != nil {
		t.Fatalf("cookies-at written for a refresh that didn't happen: %s", v)
	}

	// Without Refresh, cookies sent while healthy are still ignored.
	if err := b.applyCookies(ctx, OutboxItem{Kind: "cookies", Cookies: goodCookies}); err != nil {
		t.Fatalf("plain push while healthy: %v", err)
	}
}
