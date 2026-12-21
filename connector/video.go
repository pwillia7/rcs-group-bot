package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
)

// Videos people post. The agent can't read a phone video directly (no video
// decoder on Vercel, and the model only sees pictures), so the connector makes
// a 2x2 sheet of frames from start to end with ffmpeg (static build in the
// image, see Dockerfile) and stashes it like a photo, so the bot can see what
// the video shows.

const (
	videoMaxDownload = 150 << 20 // raw bytes; a minute of 1080p phone video is ~100 MB
	ffmpegLimit      = 2 * time.Minute
)

var ffmpegPath = func() string {
	if p := os.Getenv("FFMPEG"); p != "" {
		return p
	}
	return "ffmpeg"
}()

var ffprobePath = func() string {
	if p := os.Getenv("FFPROBE"); p != "" {
		return p
	}
	return "ffprobe"
}()

func isVideoMime(mime string) bool { return strings.HasPrefix(mime, "video/") }

// stashVideos makes a frame sheet for each video in a message and returns
// them as photo refs. Failures are logged and skipped: the message still goes on.
func (b *Bridge) stashVideos(ctx context.Context, messageID string, infos []*gmproto.MessageInfo) (frames []MediaRef) {
	for i, info := range infos {
		media := info.GetMediaContent()
		if media == nil || !isVideoMime(media.GetMimeType()) {
			continue
		}
		log := b.log.With().Str("message_id", messageID).Str("mime", media.GetMimeType()).
			Bool("has_media_id", media.GetMediaID() != "").Bool("has_thumb_id", media.GetThumbnailMediaID() != "").
			Int64("size", media.GetSize()).Logger()
		if media.GetMediaID() == "" {
			log.Warn().Msg("video has no full-size media; skipped")
			continue
		}
		dir, err := os.MkdirTemp("", "gmvideo-")
		if err != nil {
			log.Warn().Err(err).Msg("video temp dir failed")
			continue
		}
		start := time.Now()
		sheet, err := b.videoFrames(ctx, media, dir, fmt.Sprintf("media:%s:%d", messageID, i))
		os.RemoveAll(dir)
		if err != nil {
			log.Warn().Err(err).Msg("video frames failed")
			continue
		}
		frames = append(frames, *sheet)
		log.Info().Dur("took", time.Since(start)).Msg("video frames made")
	}
	return frames
}

// videoFrames downloads one video into dir and stores its frame sheet under key.
func (b *Bridge) videoFrames(ctx context.Context, media *gmproto.MediaContent, dir, key string) (*MediaRef, error) {
	in := filepath.Join(dir, "in")
	if err := b.downloadTo(ctx, media, in); err != nil {
		return nil, fmt.Errorf("download: %w", err)
	}
	cctx, cancel := context.WithTimeout(ctx, ffmpegLimit)
	defer cancel()
	info, err := probeVideo(cctx, in)
	if err != nil {
		return nil, fmt.Errorf("probe: %w", err)
	}
	sheetPath := filepath.Join(dir, "sheet.jpg")
	if err := runFFmpeg(cctx, sheetArgs(in, sheetPath, info.Seconds)...); err != nil {
		return nil, err
	}
	raw, err := os.ReadFile(sheetPath)
	if err != nil {
		return nil, err
	}
	jpg, w, h, err := toJPEG(raw)
	if err != nil {
		return nil, err
	}
	if err := b.store.SetKey(ctx, key, []byte(base64.StdEncoding.EncodeToString(jpg)), mediaTTL); err != nil {
		return nil, err
	}
	return &MediaRef{Key: key, MimeType: "image/jpeg", Width: w, Height: h, VideoFrames: true}, nil
}

// downloadTo streams a media file to disk (a video can be too big to hold twice in memory).
func (b *Bridge) downloadTo(ctx context.Context, m *gmproto.MediaContent, path string) error {
	r, err := b.cli.DownloadMedia(ctx, m.GetMediaID(), m.GetDecryptionKey())
	if err != nil {
		return err
	}
	defer r.Close()
	f, err := os.Create(path)
	if err != nil {
		return err
	}
	n, err := io.Copy(f, io.LimitReader(r, videoMaxDownload+1))
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return err
	}
	if n > videoMaxDownload {
		return fmt.Errorf("over %d MB", videoMaxDownload>>20)
	}
	return nil
}

type videoInfo struct {
	Seconds  float64
	Width    int // as stored; a phone video's rotation isn't applied here
	Height   int
	HasAudio bool
}

func probeVideo(ctx context.Context, path string) (videoInfo, error) {
	out, err := exec.CommandContext(ctx, ffprobePath, "-v", "error", "-show_entries", "format=duration:stream=codec_type,width,height", "-of", "json", path).Output()
	if err != nil {
		return videoInfo{}, fmt.Errorf("%w: %s", err, stderrOf(err))
	}
	return parseProbe(out)
}

func parseProbe(out []byte) (videoInfo, error) {
	var p struct {
		Format struct {
			Duration string `json:"duration"`
		} `json:"format"`
		Streams []struct {
			CodecType string `json:"codec_type"`
			Width     int    `json:"width"`
			Height    int    `json:"height"`
		} `json:"streams"`
	}
	if err := json.Unmarshal(out, &p); err != nil {
		return videoInfo{}, err
	}
	var info videoInfo
	info.Seconds, _ = strconv.ParseFloat(p.Format.Duration, 64)
	hasVideo := false
	for _, s := range p.Streams {
		switch s.CodecType {
		case "video":
			if !hasVideo {
				hasVideo, info.Width, info.Height = true, s.Width, s.Height
			}
		case "audio":
			info.HasAudio = true
		}
	}
	if !hasVideo {
		return info, fmt.Errorf("no video stream")
	}
	return info, nil
}

// sheetArgs: four frames spread over the clip, tiled 2x2, each at most 784 px
// on its long side (the sheet then fits the 1568 px picture limit).
func sheetArgs(in, out string, seconds float64) []string {
	if seconds <= 0 {
		seconds = 1
	}
	vf := fmt.Sprintf("fps=4/%.3f,scale=784:784:force_original_aspect_ratio=decrease,tile=2x2", seconds)
	return []string{"-nostdin", "-v", "error", "-y", "-i", in, "-vf", vf, "-frames:v", "1", "-q:v", "3", out}
}

func runFFmpeg(ctx context.Context, args ...string) error {
	if out, err := exec.CommandContext(ctx, ffmpegPath, args...).CombinedOutput(); err != nil {
		return fmt.Errorf("%w: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

func stderrOf(err error) string {
	if ee, ok := err.(*exec.ExitError); ok {
		return strings.TrimSpace(string(ee.Stderr))
	}
	return ""
}
