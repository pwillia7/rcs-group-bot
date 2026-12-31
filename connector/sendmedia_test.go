package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestFetchMediaRejects(t *testing.T) {
	for _, u := range []string{
		"http://example.com/a.gif",       // not https
		"https://127.0.0.1/a.gif",        // loopback
		"https://169.254.169.254/latest", // link-local metadata
		"https://10.0.0.1/a.gif",         // private
		"file:///etc/passwd",
	} {
		if _, _, _, err := fetchMedia(context.Background(), u); err == nil {
			t.Errorf("%s: expected error", u)
		}
	}
}

func TestFetchMediaLive(t *testing.T) {
	u := os.Getenv("LIVE_MEDIA_URL")
	if u == "" {
		t.Skip("set LIVE_MEDIA_URL")
	}
	data, mimeType, name, err := fetchMedia(context.Background(), u)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("%s %s %d bytes", name, mimeType, len(data))
}

func TestShrinkVideo(t *testing.T) {
	if _, err := exec.LookPath(ffmpegPath); err != nil {
		t.Skip("no ffmpeg")
	}
	ctx := context.Background()
	in := filepath.Join(t.TempDir(), "in.mp4")
	// Noise doesn't compress, so this is as hard as a clip gets.
	if err := runFFmpeg(ctx, "-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=320x576:rate=24:duration=8,noise=alls=60:allf=t",
		"-f", "lavfi", "-i", "sine=duration=8", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "10", "-c:a", "aac", in); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(in)
	if err != nil {
		t.Fatal(err)
	}
	const max, target = 2_500_000, 2_200_000
	if len(data) <= max {
		t.Fatalf("test clip is only %d bytes", len(data))
	}
	small, err := shrinkVideo(ctx, data, max, target)
	if err != nil {
		t.Fatal(err)
	}
	if len(small) > max {
		t.Fatalf("%d bytes, over %d", len(small), max)
	}
	out := filepath.Join(t.TempDir(), "out.mp4")
	if err := os.WriteFile(out, small, 0o600); err != nil {
		t.Fatal(err)
	}
	info, err := probeVideo(ctx, out)
	if err != nil || info.Width != 320 || info.Height != 576 || !info.HasAudio || info.Seconds < 7.9 || info.Seconds > 8.2 {
		t.Fatalf("got %+v, %v", info, err)
	}
	if _, err := shrinkVideo(ctx, data, 100_000, 90_000); err == nil {
		t.Fatal("a clip that can't fit should fail")
	}
}

func TestFailureNotice(t *testing.T) {
	gone := fmt.Errorf("%w: https://secret.example/x?token=1", errPermanent)
	n := failureNotice(OutboxItem{ID: "image:a", ConversationID: "1", MediaURL: "https://x/y.mp4", Text: "🦙 Plot twist"}, gone)
	if n == nil || n.ID != "failed:image:a" || n.MediaURL != "" || !strings.Contains(n.Text, "Plot twist") || strings.Contains(n.Text, "secret") {
		t.Fatalf("notice = %+v", n)
	}
	if n := failureNotice(OutboxItem{ID: "a", MediaURL: "https://x", Text: "🦙"}, gone); n == nil || strings.Contains(n.Text, "It was") {
		t.Fatalf("no caption: %+v", n)
	}
	if failureNotice(OutboxItem{ID: "a", Text: "hi"}, gone) != nil || failureNotice(OutboxItem{ID: "a", MediaURL: "https://x"}, errors.New("HTTP 401")) != nil {
		t.Fatal("only attachments that won't be retried get a notice")
	}
}
