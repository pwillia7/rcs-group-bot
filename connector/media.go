package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"fmt"
	"image"
	_ "image/gif"
	"image/jpeg"
	_ "image/png"
	"io"
	"strings"
	"time"

	"golang.org/x/image/draw"
	_ "golang.org/x/image/webp"

	"go.mau.fi/mautrix-gmessages/pkg/libgm"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
)

// MediaRef points the agent at an image the connector stashed in Redis.
type MediaRef struct {
	Key      string `json:"key"` // <prefix>:<key> holds base64 JPEG
	MimeType string `json:"mimeType"`
	Width    int    `json:"width"`
	Height   int    `json:"height"`
	// A sheet of frames from a posted video (video.go), not a photo.
	VideoFrames bool `json:"videoFrames,omitempty"`
	// Only a preview arrived (the full size never did): the picture's real size.
	// A late full-size image replaces the preview under the same Key.
	FullWidth  int `json:"fullWidth,omitempty"`
	FullHeight int `json:"fullHeight,omitempty"`
}

const (
	mediaMaxDownload = 20 << 20 // 20 MiB raw
	mediaMaxSide     = 1568     // long side after downscale (good for Claude and Qwen)
	mediaTTL         = 72 * time.Hour
)

const (
	// How long to hold a photo message waiting for its full-size image before
	// forwarding whatever we have (thumbnail, or nothing).
	mediaWaitMax = 20 * time.Second
	// The phone owner's own photos upload from the phone, which can take longer
	// than that for a 12 MP photo (a 2.8 MB one missed 20 s, and the bot got a
	// 450x600 thumbnail). The agent waits a little longer than this.
	mediaWaitMaxOutgoing = 60 * time.Second
	// Agent-visible marker: "a photo is on its way in this conversation".
	photoPendingTTL = 75 * time.Second
	// After a thumbnail was forwarded, a full-size image arriving within this
	// long replaces it under the same media key (anything that reads it later gets that).
	thumbUpgradeTTL = time.Hour
)

// imageState reports whether every image (or video) part is ready for a full-size download.
// Outgoing photos first arrive with no media ID at all (still uploading from the
// phone); incoming RCS photos can arrive with only a thumbnail or a tiny inline
// preview until the full image is requested. Both get a later update for the same message ID.
func imageState(infos []*gmproto.MessageInfo) (hasImage, complete bool, thumbOnly []string) {
	complete = true
	for _, info := range infos {
		m := info.GetMediaContent()
		// Videos too (video.go): a message forwarded before its video is
		// downloadable reaches the agent without it.
		if m == nil || (!strings.HasPrefix(m.GetMimeType(), "image/") && !isVideoMime(m.GetMimeType())) {
			continue
		}
		hasImage = true
		switch {
		case m.GetMediaID() != "":
		case m.GetThumbnailMediaID() != "" || len(m.GetMediaData()) > 0:
			// A thumbnail ID or inline bytes are only a tiny preview (~50px):
			// ask the phone for the full-size image and wait for the update.
			complete = false
			thumbOnly = append(thumbOnly, info.GetActionMessageID())
		default:
			complete = false
		}
	}
	return
}

func (b *Bridge) setPhotoPending(ctx context.Context, convID string, pending bool) {
	if !pending && b.photosParked(convID) {
		// Another photo here still waits for its full size (waitForMedia): the
		// agent must keep waiting for it too. 12-18: two photos sent for one
		// request; the first one's forward cleared the flag, and the turn started
		// 6 s before the second arrived, with only one of them.
		pending = true
	}
	if pending {
		_ = b.store.SetKey(ctx, "photo-pending:"+convID, []byte("1"), photoPendingTTL)
	} else {
		_ = b.store.SetKey(ctx, "photo-pending:"+convID, []byte("0"), 5*time.Second)
	}
}

// stashImages downloads the images in a message, downsizes them to JPEG and
// stores them in Redis for the agent. Non-image media is ignored here.
func (b *Bridge) stashImages(ctx context.Context, messageID string, infos []*gmproto.MessageInfo) []MediaRef {
	var refs []MediaRef
	for i, info := range infos {
		media := info.GetMediaContent()
		if media == nil || !strings.HasPrefix(media.GetMimeType(), "image/") {
			continue
		}
		raw, err := b.downloadMedia(ctx, media)
		if err != nil {
			b.log.Warn().Err(err).Str("message_id", messageID).Msg("media download failed")
			continue
		}
		jpg, w, h, err := toJPEG(raw)
		b.log.Info().Str("message_id", messageID).Str("mime", media.GetMimeType()).
			Bool("has_media_id", media.GetMediaID() != "").Bool("has_thumb_id", media.GetThumbnailMediaID() != "").
			Int("inline_bytes", len(media.GetMediaData())).Int64("size", media.GetSize()).
			Int64("dim_w", media.GetDimensions().GetWidth()).Int64("dim_h", media.GetDimensions().GetHeight()).
			Int("raw_bytes", len(raw)).Int("out_w", w).Int("out_h", h).Msg("media fetched")
		if err != nil {
			// e.g. HEIC: Go can't decode it; the agent just sees "[sent image/heic]".
			b.log.Warn().Err(err).Str("mime", media.GetMimeType()).Msg("media decode failed")
			continue
		}
		key := fmt.Sprintf("media:%s:%d", messageID, i)
		if err := b.store.SetKey(ctx, key, []byte(base64.StdEncoding.EncodeToString(jpg)), mediaTTL); err != nil {
			b.log.Warn().Err(err).Msg("media stash failed")
			continue
		}
		ref := MediaRef{Key: key, MimeType: "image/jpeg", Width: w, Height: h}
		if media.GetMediaID() == "" {
			ref.FullWidth, ref.FullHeight = int(media.GetDimensions().GetWidth()), int(media.GetDimensions().GetHeight())
		}
		refs = append(refs, ref)
	}
	return refs
}

func (b *Bridge) downloadMedia(ctx context.Context, m *gmproto.MediaContent) ([]byte, error) {
	var r io.ReadCloser
	var err error
	switch {
	case m.GetMediaID() != "":
		r, err = b.cli.DownloadMedia(ctx, m.GetMediaID(), m.GetDecryptionKey())
	case m.GetThumbnailMediaID() != "":
		r, err = b.cli.DownloadMedia(ctx, m.GetThumbnailMediaID(), m.GetThumbnailDecryptionKey())
	case len(m.GetMediaData()) > 0:
		return m.GetMediaData(), nil
	default:
		return nil, fmt.Errorf("no media id")
	}
	if err != nil {
		return nil, err
	}
	defer r.Close()
	return io.ReadAll(io.LimitReader(r, mediaMaxDownload))
}

func toJPEG(raw []byte) ([]byte, int, int, error) {
	img, _, err := image.Decode(bytes.NewReader(raw))
	if err != nil {
		return nil, 0, 0, err
	}
	bounds := img.Bounds()
	w, h := bounds.Dx(), bounds.Dy()
	if long := max(w, h); long > mediaMaxSide {
		scale := float64(mediaMaxSide) / float64(long)
		nw, nh := max(1, int(float64(w)*scale)), max(1, int(float64(h)*scale))
		dst := image.NewRGBA(image.Rect(0, 0, nw, nh))
		draw.CatmullRom.Scale(dst, dst.Bounds(), img, bounds, draw.Over, nil)
		img, w, h = dst, nw, nh
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 85}); err != nil {
		return nil, 0, 0, err
	}
	return buf.Bytes(), w, h, nil
}

// photosParked reports whether a photo in this conversation is waiting in
// waitForMedia (the one being forwarded has already left mediaWaits).
func (b *Bridge) photosParked(convID string) bool {
	parked := false
	b.mediaWaits.Range(func(_, v any) bool {
		if m, ok := v.(*libgm.WrappedMessage); ok && m.GetConversationID() == convID {
			parked = true
			return false
		}
		return true
	})
	return parked
}
