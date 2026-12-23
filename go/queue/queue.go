// Package queue is the app's queue, on the jobs table `tylix queue:work`
// uses, with Node's columns, statuses, claim and retry rules (@tylix/core's
// dispatch and retry.js):
//
//	queue.Dispatch(ctx, d, "SendInvoice", map[string]any{"invoiceId": 7}, 0)
//
// A pending row that any worker with a handler for SendInvoice runs: Node
// (app/jobs), Rust or Go (Worker, which App.Jobs registers handlers for).
// Defaults come from QUEUE_TRIES, QUEUE_BACKOFF, QUEUE_TIMEOUT and
// QUEUE_KEEP_DONE_DAYS (or queue in tylix.config), as in Node.
package queue

import (
	"context"
	"errors"
	"slices"
	"strings"
	"sync"
	"time"

	"go.tylix.dev/clock"
	"go.tylix.dev/db"
	"go.tylix.dev/ordered"
	"go.tylix.dev/trace"
)

// notifyChannel announces a new job on PostgreSQL; the payload is the
// job's name. Node and Rust use the same channel.
const notifyChannel = "tylix_jobs"

// Dispatch queues job with payload (any JSON value), to run after delay
// (0: at once). It returns the stored row.
func Dispatch(ctx context.Context, d *db.DB, job string, payload any, delay time.Duration) (db.Row, error) {
	ctx, span := trace.StartKind(ctx, trace.Producer, "", "dispatch "+job,
		"messaging.system", "tylix", "messaging.operation.name", "send", "messaging.destination.name", job)
	row, err := dispatch(ctx, d, job, payload, delay)
	span.Fail(err)
	span.End()
	return row, err
}

// traced is whether a database's jobs table has the traceparent column
// ("tylix make:queue-tracing"), which ties a job to the request that queued
// it. Asked once.
var traced sync.Map // *db.DB: bool

func storesTrace(ctx context.Context, d *db.DB) bool {
	if known, ok := traced.Load(d); ok {
		return known.(bool)
	}
	columns, err := d.Columns(ctx, "jobs")
	if err != nil {
		return false
	}
	found := slices.Contains(columns, "traceparent")
	traced.Store(d, found)
	return found
}

func dispatch(ctx context.Context, d *db.DB, job string, payload any, delay time.Duration) (db.Row, error) {
	text, err := ordered.MarshalString(payload)
	if err != nil {
		return nil, err
	}
	values := ordered.New("job", job, "payload", text, "status", "pending", "attempts", 0)
	if parent := trace.Parent(ctx); parent != "" && storesTrace(ctx, d) {
		values.Set("traceparent", parent)
	}
	// Only set when delayed, so a jobs table made before retries (no
	// available_at column) keeps working for jobs that run at once.
	if delay > 0 {
		values.Set("available_at", db.ISO(clock.Now().Add(delay)))
	}
	row, err := d.Table("jobs").Create(ctx, values)
	var e *db.Error
	if err != nil && delay > 0 && errors.As(err, &e) && strings.Contains(e.Message, "available_at") {
		return nil, errors.New(`dispatch with a delay needs the available_at column on the jobs table. Run "tylix make:queue-retries" then "tylix migrate"`)
	}
	if err == nil && delay <= 0 && d.CanListen() {
		// Waiting workers look at once (Node's and Rust's too). In a
		// transaction it is sent when that commits. The job is stored either
		// way: a worker that hears nothing finds it at its next poll.
		_, _ = d.Get(ctx, "SELECT pg_notify(?, ?) AS sent", notifyChannel, job)
	}
	return row, err
}
