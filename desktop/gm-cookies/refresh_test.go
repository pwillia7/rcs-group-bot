package main

import (
	"testing"
	"time"
)

func TestDueForRefresh(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	ago := func(d time.Duration) int64 { return now.Add(-d).Unix() }
	cases := []struct {
		state string
		at    int64
		want  bool
	}{
		{"ok", ago(30 * time.Minute), false},
		{"ok", ago(95 * time.Minute), true},
		{"ok", 0, true},                             // age unknown (before the connector records it)
		{"need-cookies", ago(3 * time.Hour), false}, // the normal push handles it
		{"verifying", ago(3 * time.Hour), false},
	}
	for _, c := range cases {
		if got := dueForRefresh(c.state, c.at, now, 90*time.Minute); got != c.want {
			t.Errorf("dueForRefresh(%q, %v ago) = %v, want %v", c.state, now.Sub(time.Unix(c.at, 0)), got, c.want)
		}
	}
	if dueForRefresh("ok", 0, now, 0) {
		t.Error("refresh-after 0 must turn refreshes off")
	}
}

func TestTriedRecently(t *testing.T) {
	dir := t.TempDir()
	now := time.Unix(1_800_000_000, 0)
	if triedRecently(dir, now, 15*time.Minute) {
		t.Fatal("no file yet")
	}
	markTried(dir, now)
	if !triedRecently(dir, now.Add(5*time.Minute), 15*time.Minute) {
		t.Fatal("tried 5 min ago")
	}
	if triedRecently(dir, now.Add(20*time.Minute), 15*time.Minute) {
		t.Fatal("tried 20 min ago")
	}
}
