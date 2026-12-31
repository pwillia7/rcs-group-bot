package main

import (
	"errors"
	"strings"
	"testing"

	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
)

// A refused full-size request must not look like a dead session to authWatch.
func TestQuiet401(t *testing.T) {
	got := quiet401(errors.New("request failed: HTTP 401: nope"))
	if strings.Contains(strings.ToLower(got), "http 401") || !strings.Contains(got, "401") {
		t.Error(got)
	}
}

// A photo's full size isn't always announced; the message is read again.
func TestFindComplete(t *testing.T) {
	msg := func(id string, media *gmproto.MediaContent) *gmproto.Message {
		return &gmproto.Message{MessageID: id, MessageInfo: []*gmproto.MessageInfo{{Data: &gmproto.MessageInfo_MediaContent{MediaContent: media}}}}
	}
	preview := msg("p", &gmproto.MediaContent{MimeType: "image/png", MediaData: []byte("tiny")})
	full := msg("f", &gmproto.MediaContent{MimeType: "image/png", MediaID: "id", MediaData: []byte("tiny")})
	all := []*gmproto.Message{{MessageID: "text"}, preview, full}
	if findComplete(all, "p") != nil {
		t.Error("a preview isn't complete")
	}
	if findComplete(all, "f") != full {
		t.Error("the full-size photo wasn't found")
	}
	if findComplete(all, "text") != nil || findComplete(all, "gone") != nil {
		t.Error("no photo to find")
	}
}
