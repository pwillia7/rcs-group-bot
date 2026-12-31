package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"

	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
)

// Outbound attachments: the agent sends a public https URL (a GIF, image or
// short video); the connector downloads it and sends it as a real RCS
// attachment, so it shows up inline instead of as a link.

const (
	sendMediaMax = 25 << 20 // 25 MiB; RCS allows more, but GIFs past this are unwieldy
	// A video over sendMediaMax is re-encoded to fit (shrinkVideo), so more is
	// downloaded than is sent. A 31 MiB one was once dropped
	// three times while the bot told the group it had posted.
	fetchMediaMax = 100 << 20
	shrinkTarget  = 22 << 20 // aim under the limit: a bitrate cap isn't exact
)

// publicOnly refuses connections to loopback/private/link-local addresses, so
// a media URL can't be used to reach anything internal (checked after DNS
// resolution, at dial time, which also covers redirects).
func publicOnly(_, address string, _ syscall.RawConn) error {
	host, _, err := net.SplitHostPort(address)
	if err != nil {
		return err
	}
	ip := net.ParseIP(host)
	if ip == nil || ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() ||
		ip.IsUnspecified() || ip.IsMulticast() || ip.IsInterfaceLocalMulticast() {
		return fmt.Errorf("refusing non-public address %s", host)
	}
	return nil
}

var mediaClient = &http.Client{
	Timeout: 45 * time.Second,
	Transport: &http.Transport{
		Proxy:                 nil,
		DialContext:           (&net.Dialer{Timeout: 10 * time.Second, Control: publicOnly}).DialContext,
		TLSHandshakeTimeout:   10 * time.Second,
		ResponseHeaderTimeout: 20 * time.Second,
	},
	CheckRedirect: func(req *http.Request, via []*http.Request) error {
		if len(via) >= 5 {
			return errors.New("too many redirects")
		}
		if req.URL.Scheme != "https" {
			return errors.New("redirect to non-https URL")
		}
		return nil
	},
}

// fetchMedia downloads a public https URL and returns its bytes, MIME type and a file name.
func fetchMedia(ctx context.Context, raw string) ([]byte, string, string, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.Host == "" {
		return nil, "", "", fmt.Errorf("%w: media URL must be https: %q", errPermanent, raw)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, "", "", err
	}
	req.Header.Set("User-Agent", "Mozilla/5.0 (compatible; rcs-group-bot)")
	req.Header.Set("Accept", "image/gif,image/*,video/*;q=0.8,audio/*;q=0.8")
	resp, err := mediaClient.Do(req)
	if err != nil {
		return nil, "", "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		err := fmt.Errorf("media download: HTTP %d", resp.StatusCode)
		if resp.StatusCode >= 400 && resp.StatusCode < 500 && resp.StatusCode != http.StatusRequestTimeout && resp.StatusCode != http.StatusTooManyRequests {
			err = fmt.Errorf("%w: %w", errPermanent, err) // gone or forbidden: a retry won't fix it
		}
		return nil, "", "", err
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, fetchMediaMax+1))
	if err != nil {
		return nil, "", "", err
	}
	if len(data) > fetchMediaMax {
		return nil, "", "", fmt.Errorf("%w: media is over %d MiB", errPermanent, fetchMediaMax>>20)
	}
	// Trust the bytes over the header (CDNs often say octet-stream or webp-negotiate).
	mimeType := http.DetectContentType(data)
	if mimeType == "application/octet-stream" || mimeType == "text/plain; charset=utf-8" {
		mimeType, _, _ = mime.ParseMediaType(resp.Header.Get("Content-Type"))
	}
	if i := strings.IndexByte(mimeType, ';'); i >= 0 {
		mimeType = strings.TrimSpace(mimeType[:i])
	}
	if !strings.HasPrefix(mimeType, "image/") && !strings.HasPrefix(mimeType, "video/") && !strings.HasPrefix(mimeType, "audio/") {
		return nil, "", "", fmt.Errorf("%w: not an image, video or audio (%s)", errPermanent, mimeType)
	}
	name := path.Base(resp.Request.URL.Path)
	if name == "" || name == "/" || name == "." || !strings.Contains(name, ".") {
		ext := strings.TrimPrefix(mimeType[strings.IndexByte(mimeType, '/')+1:], "x-")
		name = "media." + ext
	}
	return data, mimeType, name, nil
}

// mediaInfo downloads and uploads item.MediaURL to Google, returning the
// MessageInfo to send in place of (or alongside) text.
func (b *Bridge) mediaInfo(ctx context.Context, mediaURL string) (*gmproto.MessageInfo, error) {
	data, mimeType, name, err := fetchMedia(ctx, mediaURL)
	if err != nil {
		return nil, err
	}
	if len(data) > sendMediaMax {
		if !isVideoMime(mimeType) {
			return nil, fmt.Errorf("%w: media is over %d MiB", errPermanent, sendMediaMax>>20)
		}
		start, was := time.Now(), len(data)
		if data, err = shrinkVideo(ctx, data, sendMediaMax, shrinkTarget); err != nil {
			if ctx.Err() == nil { // not just the connector shutting down: a retry won't fix it
				err = fmt.Errorf("%w: %w", errPermanent, err)
			}
			return nil, fmt.Errorf("shrink video: %w", err)
		}
		mimeType, name = "video/mp4", strings.TrimSuffix(name, path.Ext(name))+".mp4"
		b.log.Info().Int("from_bytes", was).Int("bytes", len(data)).Dur("took", time.Since(start)).Msg("shrank outbound video to fit")
	}
	content, err := b.cli.UploadMedia(ctx, data, name, mimeType)
	if err != nil {
		return nil, fmt.Errorf("upload media: %w", err)
	}
	b.log.Info().Str("mime", mimeType).Int("bytes", len(data)).Msg("uploaded outbound media")
	return &gmproto.MessageInfo{Data: &gmproto.MessageInfo_MediaContent{MediaContent: content}}, nil
}

// shrinkVideo re-encodes a video at the same size and frame rate with its
// bitrate capped so the file comes to about target bytes, and never over max.
func shrinkVideo(ctx context.Context, data []byte, max, target int) ([]byte, error) {
	dir, err := os.MkdirTemp("", "gmshrink-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	in, out := filepath.Join(dir, "in"), filepath.Join(dir, "out.mp4")
	if err := os.WriteFile(in, data, 0o600); err != nil {
		return nil, err
	}
	cctx, cancel := context.WithTimeout(ctx, ffmpegLimit)
	defer cancel()
	info, err := probeVideo(cctx, in)
	if err != nil {
		return nil, fmt.Errorf("probe: %w", err)
	}
	if info.Seconds <= 0 {
		return nil, errors.New("unknown length")
	}
	// The second try is for a clip that overshot its cap.
	for _, size := range []int{target, target * 2 / 3} {
		const audioKbps = 128
		kbps := int(float64(size)*8/1000/info.Seconds) - audioKbps
		if kbps < 200 {
			return nil, fmt.Errorf("%.0f s is too long to fit in %d MiB", info.Seconds, max>>20)
		}
		if err := runFFmpeg(cctx, "-nostdin", "-v", "error", "-y", "-i", in,
			"-map", "0:v:0", "-map", "0:a:0?",
			"-c:v", "libx264", "-preset", "veryfast", "-crf", "20",
			"-maxrate", fmt.Sprintf("%dk", kbps), "-bufsize", fmt.Sprintf("%dk", kbps*2), "-pix_fmt", "yuv420p",
			"-c:a", "aac", "-b:a", fmt.Sprintf("%dk", audioKbps),
			"-threads", "2", "-movflags", "+faststart", out); err != nil {
			return nil, err
		}
		small, err := os.ReadFile(out)
		if err != nil {
			return nil, err
		}
		if len(small) <= max {
			return small, nil
		}
	}
	return nil, fmt.Errorf("still over %d MiB after shrinking", max>>20)
}

// failureNotice is what the chat is told when an attachment can't be sent and
// won't be retried; nil when there's nothing to tell. The agent only knows the
// item was queued, so it has already said it posted.
func failureNotice(item OutboxItem, err error) *OutboxItem {
	if item.MediaURL == "" || item.Kind != "" && item.Kind != "text" || !errors.Is(err, errPermanent) {
		return nil
	}
	id := ""
	if item.ID != "" {
		id = "failed:" + item.ID
	}
	text := "⚠️ I couldn't send an attachment, so it isn't in the chat."
	if caption := strings.TrimSpace(item.Text); utf8.RuneCountInString(caption) > 2 { // more than just the marker emoji
		text += " It was: " + caption
	}
	return &OutboxItem{ID: id, ConversationID: item.ConversationID, Text: text}
}
