// Package queue puts jobs on the app's queue, as dispatch() does in Node:
// a pending row in the jobs table that `tylix queue:work` (Node or any
// other backend) runs. Workers in Go, retries and the scheduler follow in
// step G5 (rfcs/0002-go-and-java-backends.md).
package queue

import (
	"context"
	"errors"
	"strings"
	"time"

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
		values.Set("available_at", db.ISO(time.Now().Add(delay)))
	}
	row, err := d.Table("jobs").Create(ctx, values)
	var e *db.Error
	if err != nil && delay > 0 && errors.As(err, &e) && strings.Contains(e.Message, "available_at") {
		return nil, errors.New(`dispatch with a delay needs the available_at column on the jobs table. Run "tylix make:queue-retries" then "tylix migrate"`)
	}
	return row, err
}
