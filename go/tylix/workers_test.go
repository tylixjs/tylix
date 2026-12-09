package tylix

import (
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/tylixjs/tylix/go/channels"
	"github.com/tylixjs/tylix/go/env"
	"github.com/tylixjs/tylix/go/ordered"
)

func noop(*Ctx) error { return nil }

func TestScheduleLikeNode(t *testing.T) {
	for text, want := range map[string]time.Duration{"30s": 30 * time.Second, "5m": 5 * time.Minute, "2h": 2 * time.Hour} {
		if d, ok := parseInterval(text); !ok || d != want {
			t.Errorf("%s: %v", text, d)
		}
	}
	for _, bad := range []string{"", "5", "m", "5d", "-5m", "0s", "5 m"} {
		if _, ok := parseInterval(bad); ok {
			t.Errorf("%q should fail", bad)
		}
	}
	func() {
		defer func() {
			if p := recover(); p == nil || !strings.Contains(p.(string), `Invalid interval "5 minutes"`) {
				t.Errorf("panic %v", p)
			}
		}()
		(&Schedule{}).Every("5 minutes", "x", noop)
	}()
	func() {
		defer func() {
			if p := recover(); p == nil {
				t.Error("24:00 should panic")
			}
		}()
		(&Schedule{}).Daily("24:00", "x", noop)
	}()
	var s Schedule
	s.Every("5m", "often", noop).Daily("03:00", "nightly", noop)
	at := func(h, m int) time.Time { return time.Date(2026, 12, 3, h, m, 0, 0, time.Local) }
	names := func(ts []*task) []string {
		out := []string{}
		for _, t := range ts {
			out = append(out, t.name)
		}
		return out
	}
	steps := []struct {
		at   time.Time
		want []string
	}{
		{at(2, 59), []string{"often"}},
		{at(3, 0), []string{"nightly"}},
		{at(3, 0).Add(30 * time.Second), []string{}},
		{at(3, 5), []string{"often"}},
		{at(3, 0).AddDate(0, 0, 1), []string{"often", "nightly"}},
	}
	for i, step := range steps {
		if got := names(s.due(step.at)); !slices.Equal(got, step.want) {
			t.Errorf("step %d: %v, want %v", i, got, step.want)
		}
	}
	if d := s.Describe(); !slices.Equal(d, []string{"often (every 5m)", "nightly (daily 03:00)"}) {
		t.Error(d)
	}
}

func TestDescribeListsWorkers(t *testing.T) {
	a := WithEnv(env.FromMap(nil)).
		Jobs(func(q *Jobs) {
			q.Job("B", func(*Job) error { return nil })
			q.Job("A", func(*Job) error { return nil })
		}).
		Channels(func(c *channels.Channels) { c.Channel("chat").Relay() }).
		Seeders(func(s *Seeders) { s.Seeder("Second", noop).Seeder("First", noop).Seeder("Second", noop) }).
		Schedule(func(s *Schedule) { s.Every("1h", "sync", noop) })
	d := a.Describe()
	for key, want := range map[string]string{"jobs": `["A","B"]`, "channels": `["chat"]`, "seeders": `["Second","First"]`, "schedule": `["sync (every 1h)"]`} {
		v, _ := d.Get(key)
		if got, _ := ordered.MarshalString(v); got != want {
			t.Errorf("%s: %s", key, got)
		}
	}
	if code := WithEnv(env.FromMap(nil)).runCommand("queue:work", nil); code != 1 {
		t.Errorf("queue:work with no jobs: %d", code)
	}
	if code := WithEnv(env.FromMap(nil)).runCommand("nope", nil); code != 2 {
		t.Errorf("unknown: %d", code)
	}
}
