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
	"strings"
	"time"

	"github.com/tylixjs/tylix/go/clock"
	"github.com/tylixjs/tylix/go/db"
	"github.com/tylixjs/tylix/go/ordered"
)

// Dispatch queues job with payload (any JSON value), to run after delay
// (0: at once). It returns the stored row.
func Dispatch(ctx context.Context, d *db.DB, job string, payload any, delay time.Duration) (db.Row, error) {
	text, err := ordered.MarshalString(payload)
	if err != nil {
		return nil, err
	}
	values := ordered.New("job", job, "payload", text, "status", "pending", "attempts", 0)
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
	return row, err
}
