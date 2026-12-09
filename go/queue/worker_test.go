package queue

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/tylixjs/tylix/go/db"
	"github.com/tylixjs/tylix/go/env"
	"github.com/tylixjs/tylix/go/ordered"
)

func TestBackoffLikeRetryJS(t *testing.T) {
	list := Options{Backoff: List(10, 60, 300), MaxBackoff: 3600}
	for attempt, want := range map[int]float64{1: 10, 2: 60, 3: 300, 4: 300} {
		if got := list.BackoffSeconds(attempt, 0.5); got != want {
			t.Errorf("list attempt %d: %v", attempt, got)
		}
	}
	exp := Options{Backoff: Exponential(), MaxBackoff: 8}
	if exp.BackoffSeconds(1, 0) != 0.5 || exp.BackoffSeconds(4, 1) != 8 || exp.BackoffSeconds(10, 1) != 8 {
		t.Error("exponential")
	}
	o := OptionsFromEnv(env.FromMap(map[string]string{"QUEUE_TRIES": "3", "QUEUE_BACKOFF": "5,10", "QUEUE_TIMEOUT": "2.5", "QUEUE_KEEP_DONE_DAYS": "0"}))
	if o.Tries != 3 || o.BackoffSeconds(2, 0) != 10 || o.Timeout != 2500*time.Millisecond || o.KeepDoneDays != 0 {
		t.Errorf("%+v", o)
	}
	if o := OptionsFromEnv(env.FromMap(nil)); o.Tries != 1 || o.KeepDoneDays != 7 || o.BackoffSeconds(1, 0) != 0 {
		t.Errorf("defaults %+v", o)
	}
}

func jobsDB(t *testing.T) *db.DB {
	t.Helper()
	d, err := db.OpenSQLite(filepath.Join(t.TempDir(), "q.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { d.Close() })
	_, err = d.Run(context.Background(), `CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, job TEXT, payload TEXT, status TEXT, attempts INTEGER, error TEXT, available_at TEXT, created_at TEXT, updated_at TEXT)`)
	if err != nil {
		t.Fatal(err)
	}
	return d
}

func waitRow(t *testing.T, d *db.DB, id any) db.Row {
	t.Helper()
	for range 200 {
		row, _ := d.Table("jobs").Find(context.Background(), id)
		if s, _ := row.String("status"); s == "done" || s == "failed" {
			return row
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("job %v never finished", id)
	return nil
}

func TestWorker(t *testing.T) {
	ctx := context.Background()
	d := jobsDB(t)
	var mu sync.Mutex
	var seen []string
	note := func(job *Job) {
		mu.Lock()
		defer mu.Unlock()
		var p struct{ N int }
		_ = job.Bind(&p)
		seen = append(seen, job.Name)
	}
	reg := NewRegistry()
	reg.Register("Echo", func(_ context.Context, job *Job) error { note(job); return nil })
	reg.Register("Flaky", func(_ context.Context, job *Job) error {
		note(job)
		if job.Attempt == 1 {
			return errors.New("first attempt fails")
		}
		return nil
	}).Tries(3).Backoff(Fixed(0))
	failedHook := make(chan string, 1)
	reg.Register("Fails", func(_ context.Context, job *Job) error {
		note(job)
		if job.Attempt == 2 {
			return Permanentf("gave up")
		}
		return errors.New("always fails")
	}).Tries(5).Backoff(Fixed(0)).Failed(func(_ context.Context, job *Job, err error) { failedHook <- err.Error() })
	reg.Register("Panics", func(context.Context, *Job) error { panic("boom") })
	reg.Register("Slow", func(ctx context.Context, _ *Job) error {
		<-ctx.Done()
		return ctx.Err()
	}).Timeout(50 * time.Millisecond)

	// A job of another worker's, and stale/old rows maintenance finds.
	other, _ := Dispatch(ctx, d, "NodeEcho", ordered.New(), 0)
	old := db.ISO(time.Now().Add(-30 * 24 * time.Hour))
	stale := db.ISO(time.Now().Add(-time.Hour))
	insert := func(job, status, updated string, attempts int) any {
		row, err := d.Table("jobs").Create(ctx, ordered.New("job", job, "payload", "{}", "status", status, "attempts", attempts))
		if err != nil {
			t.Fatal(err)
		}
		id, _ := row.Get("id")
		_, _ = d.Table("jobs").Where("id", id).Update(ctx, ordered.New("updated_at", updated))
		return id
	}
	oldDone := insert("Echo", "done", old, 1)
	staleEcho := insert("Echo", "processing", stale, 0)
	staleFlaky := insert("Flaky", "processing", stale, 0)

	w := &Worker{DB: d, Jobs: reg, Poll: 20 * time.Millisecond, Log: slog.New(slog.NewTextHandler(io.Discard, nil))}
	run, stop := context.WithCancel(ctx)
	done := make(chan error, 1)
	go func() { done <- w.Run(run) }()

	ids := map[string]any{}
	for _, name := range []string{"Echo", "Flaky", "Fails", "Panics", "Slow"} {
		row, err := Dispatch(ctx, d, name, ordered.New("n", 1), 0)
		if err != nil {
			t.Fatal(err)
		}
		ids[name], _ = row.Get("id")
	}
	delayed, _ := Dispatch(ctx, d, "Echo", ordered.New(), time.Second)
	check := func(name string, id any, status string, attempts int64, message any) {
		t.Helper()
		row := waitRow(t, d, id)
		got := []any{}
		for _, k := range []string{"status", "attempts", "error"} {
			v, _ := row.Get(k)
			if n, ok := db.Int64(v); ok && k == "attempts" {
				v = n
			}
			got = append(got, v)
		}
		want, _ := ordered.MarshalString([]any{status, attempts, message})
		if text, _ := ordered.MarshalString(got); text != want {
			t.Errorf("%s: %s, want %s", name, text, want)
		}
	}
	check("echo", ids["Echo"], "done", 1, nil)
	check("flaky", ids["Flaky"], "done", 2, nil)
	check("fails", ids["Fails"], "failed", 2, "gave up")
	check("panics", ids["Panics"], "failed", 1, "the job panicked: boom")
	check("slow", ids["Slow"], "failed", 1, "Job timed out after 0.05s")
	check("stale echo, no tries left", staleEcho, "failed", 1, ReclaimedError)
	check("stale flaky, runs again", staleFlaky, "done", 2, nil)
	delayedID, _ := delayed.Get("id")
	if row, _ := d.Table("jobs").Find(ctx, delayedID); row != nil {
		if s, _ := row.String("status"); s != "pending" {
			t.Errorf("a delayed job waits, got %s", s)
		}
	}
	check("delayed", delayedID, "done", 1, nil)
	if msg := <-failedHook; msg != "gave up" {
		t.Error(msg)
	}
	otherID, _ := other.Get("id")
	if row, _ := d.Table("jobs").Find(ctx, otherID); row != nil {
		if s, _ := row.String("status"); s != "pending" {
			t.Errorf("another worker's job is left alone: %s", s)
		}
	}
	if row, _ := d.Table("jobs").Find(ctx, oldDone); row != nil {
		t.Error("old done job pruned")
	}
	stop()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}
