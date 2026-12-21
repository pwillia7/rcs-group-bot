package main

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestParseProbe(t *testing.T) {
	info, err := parseProbe([]byte(`{"streams":[{"codec_type":"video","width":1920,"height":1080},{"codec_type":"audio"}],"format":{"duration":"12.5"}}`))
	if err != nil || info.Seconds != 12.5 || info.Width != 1920 || info.Height != 1080 || !info.HasAudio {
		t.Fatalf("got %+v, %v", info, err)
	}
	if _, err := parseProbe([]byte(`{"streams":[{"codec_type":"audio"}],"format":{"duration":"3"}}`)); err == nil {
		t.Fatal("audio-only file should fail")
	}
}

// Runs the real ffmpeg commands on made-up phone videos. Skipped without ffmpeg.
func TestVideoFrames(t *testing.T) {
	if _, err := exec.LookPath(ffmpegPath); err != nil {
		t.Skip("no ffmpeg")
	}
	ctx := context.Background()
	dir := t.TempDir()
	cases := []struct {
		name  string
		gen   []string
		audio bool
	}{
		// A portrait phone video with sound at 30 fps.
		{"portrait", []string{"-f", "lavfi", "-i", "testsrc2=size=1080x1920:rate=30:duration=3", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=3", "-c:v", "libx264", "-c:a", "aac", "-shortest"}, true},
		// Stored landscape with a rotation flag (how phones save portrait), no sound.
		{"rotated-silent", nil, false},
		// A small one.
		{"small", []string{"-f", "lavfi", "-i", "testsrc2=size=320x240:rate=25:duration=2", "-c:v", "libx264"}, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			in := filepath.Join(dir, c.name+".mp4")
			if c.gen == nil {
				land := filepath.Join(dir, c.name+".land.mp4")
				if err := runFFmpeg(ctx, "-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=1920x1080:rate=30:duration=2", "-c:v", "libx264", land); err != nil {
					t.Fatal(err)
				}
				if err := runFFmpeg(ctx, "-nostdin", "-v", "error", "-y", "-display_rotation", "90", "-i", land, "-c", "copy", in); err != nil {
					t.Fatal(err)
				}
			} else if err := runFFmpeg(ctx, append(append([]string{"-nostdin", "-v", "error", "-y"}, c.gen...), in)...); err != nil {
				t.Fatal(err)
			}
			info, err := probeVideo(ctx, in)
			if err != nil {
				t.Fatal(err)
			}
			if info.HasAudio != c.audio {
				t.Fatalf("source audio %v, want %v", info.HasAudio, c.audio)
			}
			sheet := filepath.Join(dir, c.name+".jpg")
			if err := runFFmpeg(ctx, sheetArgs(in, sheet, info.Seconds)...); err != nil {
				t.Fatal(err)
			}
			if raw, err := os.ReadFile(sheet); err != nil {
				t.Fatal(err)
			} else if _, w, h, err := toJPEG(raw); err != nil || w > mediaMaxSide || h > mediaMaxSide {
				t.Fatalf("sheet %dx%d, %v", w, h, err)
			}
		})
	}
}
