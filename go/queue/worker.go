package queue

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"math/rand/v2"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"go.tylix.dev/clock"
	"go.tylix.dev/db"
	"go.tylix.dev/env"
	"go.tylix.dev/ordered"
	"go.tylix.dev/trace"
)

// The queue's housekeeping, as @tylix/core's queue/maintenance.js: a
// running job's updated_at is refreshed every 30 s; a processing job with
// no heartbeat for 5 minutes lost its worker and goes back to pending (the
// lost run counts as an attempt); done jobs older than keepDoneDays are
// deleted every hour.
const (
	heartbeatEvery  = 30 * time.Second
	staleAfter      = 5 * time.Minute
	reclaimEvery    = time.Minute
	pruneEvery      = time.Hour
	maintenanceRows = 1000
	// KeepDoneDays is QUEUE_KEEP_DONE_DAYS' default.
	KeepDoneDays = 7.0
)

// ReclaimedError is the error a job reclaimed from a stopped worker
// carries (Node's RECLAIMED_ERROR).
const ReclaimedError = "The worker stopped while running this job (no heartbeat for 5 minutes)."

// Backoff is the wait between attempts.
type Backoff struct {
	kind    int // 0 fixed, 1 list, 2 exponential
	seconds []float64
}

// Fixed waits the same number of seconds before every retry.
func Fixed(seconds float64) Backoff { return Backoff{kind: 0, seconds: []float64{seconds}} }

// List waits list[0] seconds before attempt 2, list[1] before attempt 3,
// ...; the last one repeats.
func List(seconds ...float64) Backoff { return Backoff{kind: 1, seconds: seconds} }

// Exponential waits 1 s, 2 s, 4 s ... with jitter, capped at MaxBackoff.
func Exponential() Backoff { return Backoff{kind: 2} }

// Options are a job's retry settings (jobOptions in Node).
type Options struct {
	// Tries is the number of attempts in total (at least 1).
	Tries   int
	Backoff Backoff
	// MaxBackoff caps the wait, in seconds (default 3600).
	MaxBackoff float64
	// Timeout is how long an attempt may take (0: no limit). A slower
	// attempt fails with "Job timed out after <n>s".
	Timeout time.Duration
	// KeepDoneDays: done jobs older than this are deleted (QUEUE_KEEP_DONE_DAYS,
	// default 7; 0 keeps them).
	KeepDoneDays float64
}

// DefaultOptions are QUEUE_DEFAULTS: one try, no wait.
func DefaultOptions() Options {
	return Options{Tries: 1, Backoff: Fixed(0), MaxBackoff: 3600, KeepDoneDays: KeepDoneDays}
}

func nonNegative(v any) (float64, bool) {
	var f float64
	switch x := v.(type) {
	case string:
		n, err := strconv.ParseFloat(strings.TrimSpace(x), 64)
		if err != nil {
			return 0, false
		}
		f = n
	default:
		n, ok := ordered.Number(v)
		if !ok {
			return 0, false
		}
		f = n
	}
	return f, !math.IsNaN(f) && !math.IsInf(f, 0) && f >= 0
}

func parseBackoff(v any) (Backoff, bool) {
	switch x := v.(type) {
	case string:
		raw := strings.TrimSpace(x)
		if raw == "exponential" {
			return Exponential(), true
		}
		if strings.Contains(raw, ",") {
			var list []float64
			for _, part := range strings.Split(raw, ",") {
				n, _ := strconv.ParseFloat(strings.TrimSpace(part), 64)
				list = append(list, n)
			}
			return List(list...), true
		}
		n, err := strconv.ParseFloat(raw, 64)
		return Fixed(n), err == nil
	case []any:
		list := make([]float64, 0, len(x))
		for _, item := range x {
			n, _ := ordered.Number(item)
			list = append(list, n)
		}
		return List(list...), true
	}
	if n, ok := ordered.Number(v); ok {
		return Fixed(n), true
	}
	return Backoff{}, false
}

func setting(e *env.Env, configKey, envKey string) (any, bool) {
	if v := strings.TrimSpace(e.Get(envKey)); v != "" {
		return v, true
	}
	if c := e.Config(); c != nil {
		return c.Get("queue." + configKey)
	}
	return nil, false
}

// ConcurrencyFromEnv is how many jobs a worker runs at the same time:
// QUEUE_CONCURRENCY, else queue.concurrency in tylix.config, else 1.
func ConcurrencyFromEnv(e *env.Env) int {
	if v, ok := setting(e, "concurrency", "QUEUE_CONCURRENCY"); ok {
		if n, ok := nonNegative(v); ok && n >= 1 {
			return int(min(n, 1000))
		}
	}
	return 1
}

// OptionsFromEnv is queueDefaults: the queue section of tylix.config
// (tries, backoff, maxBackoff, timeout, keepDoneDays), with QUEUE_TRIES,
// QUEUE_BACKOFF ("exponential", "30" or "10,60,300"), QUEUE_TIMEOUT and
// QUEUE_KEEP_DONE_DAYS on top.
func OptionsFromEnv(e *env.Env) Options {
	o := DefaultOptions()
	setting := func(configKey, envKey string) (any, bool) { return setting(e, configKey, envKey) }
	if v, ok := setting("tries", "QUEUE_TRIES"); ok {
		if n, ok := nonNegative(v); ok {
			o.Tries = max(1, int(math.Floor(n)))
		}
	}
	if v, ok := setting("timeout", "QUEUE_TIMEOUT"); ok {
		if n, ok := nonNegative(v); ok {
			o.Timeout = time.Duration(n * float64(time.Second))
		}
	}
	if v, ok := setting("keepDoneDays", "QUEUE_KEEP_DONE_DAYS"); ok {
		if n, ok := nonNegative(v); ok {
			o.KeepDoneDays = n
		}
	}
	if c := e.Config(); c != nil {
		if v, ok := c.Get("queue.maxBackoff"); ok {
			if n, ok := nonNegative(v); ok {
				o.MaxBackoff = n
			}
		}
	}
	if v, ok := setting("backoff", "QUEUE_BACKOFF"); ok {
		if b, ok := parseBackoff(v); ok {
			o.Backoff = b
		}
	}
	return o
}

// BackoffSeconds is backoffSeconds: the wait after attempt (1-based)
// failed. random is a number in [0, 1) for the exponential jitter.
func (o Options) BackoffSeconds(attempt int, random float64) float64 {
	var seconds float64
	switch o.Backoff.kind {
	case 0:
		if len(o.Backoff.seconds) > 0 {
			seconds = o.Backoff.seconds[0]
		}
	case 1:
		if n := len(o.Backoff.seconds); n > 0 {
			seconds = o.Backoff.seconds[min(attempt, n)-1]
		}
	case 2:
		exact := math.Min(math.Pow(2, float64(attempt-1)), o.MaxBackoff)
		// Full jitter on the upper half, so retries of many jobs spread out.
		seconds = exact/2 + random*(exact/2)
	}
	if math.IsNaN(seconds) || math.IsInf(seconds, 0) || seconds < 0 {
		seconds = 0
	}
	if o.MaxBackoff > 0 {
		seconds = math.Min(seconds, o.MaxBackoff)
	}
	return seconds
}

// PermanentError fails a job at once, without the attempts it has left
// (PermanentJobError).
type PermanentError struct{ Err error }

func (e *PermanentError) Error() string { return e.Err.Error() }
func (e *PermanentError) Unwrap() error { return e.Err }

// Permanent wraps err so the job fails for good.
func Permanent(err error) error { return &PermanentError{err} }

// Permanentf is Permanent(fmt.Errorf(...)).
func Permanentf(format string, args ...any) error {
	return &PermanentError{fmt.Errorf(format, args...)}
}

// Job is one attempt of one job, as its handler receives it.
type Job struct {
	ID   any
	Name string
	// Payload is the dispatched value, decoded as ordered.Decode reads
	// JSON. Bind decodes it into a struct.
	Payload any
	// Attempt is this attempt, from 1.
	Attempt int
	Tries   int
}

// Bind decodes the payload into v (a pointer), as json.Unmarshal does.
func (j *Job) Bind(v any) error {
	text, err := ordered.Marshal(j.Payload)
	if err != nil {
		return err
	}
	return json.Unmarshal(text, v)
}

// Handler runs one attempt. A returned error (or a panic) fails the
// attempt; a PermanentError fails the job.
type Handler func(ctx context.Context, job *Job) error

// FailedHandler runs once, after the last attempt failed.
type FailedHandler func(ctx context.Context, job *Job, err error)

// Entry is one registered job; its methods set its options.
type Entry struct {
	handler    Handler
	failed     FailedHandler
	tries      *int
	backoff    *Backoff
	maxBackoff *float64
	timeout    *time.Duration
}

// Tries sets the number of attempts in total.
func (e *Entry) Tries(n int) *Entry {
	n = max(n, 1)
	e.tries = &n
	return e
}

// Backoff sets the wait between attempts.
func (e *Entry) Backoff(b Backoff) *Entry {
	e.backoff = &b
	return e
}

// MaxBackoff caps the wait (seconds).
func (e *Entry) MaxBackoff(seconds float64) *Entry {
	e.maxBackoff = &seconds
	return e
}

// Timeout sets how long an attempt may take.
func (e *Entry) Timeout(d time.Duration) *Entry {
	e.timeout = &d
	return e
}

// Failed sets what runs after the last attempt failed.
func (e *Entry) Failed(f FailedHandler) *Entry {
	e.failed = f
	return e
}

func (e *Entry) options(defaults Options) Options {
	o := defaults
	if e.tries != nil {
		o.Tries = *e.tries
	}
	if e.backoff != nil {
		o.Backoff = *e.backoff
	}
	if e.maxBackoff != nil {
		o.MaxBackoff = *e.maxBackoff
	}
	if e.timeout != nil {
		o.Timeout = *e.timeout
	}
	return o
}

// Registry is the jobs a worker runs, by name.
type Registry struct {
	mu      sync.RWMutex
	entries map[string]*Entry
}

// NewRegistry is an empty registry.
func NewRegistry() *Registry { return &Registry{entries: map[string]*Entry{}} }

// Register sets the handler for jobs named name (what Dispatch was given;
// app/jobs/<name> in Node).
func (r *Registry) Register(name string, h Handler) *Entry {
	r.mu.Lock()
	defer r.mu.Unlock()
	e := &Entry{handler: h}
	r.entries[name] = e
	return e
}

// Names are the registered job names, sorted.
func (r *Registry) Names() []string {
	r.mu.RLock()
	defer r.mu.RUnlock()
	names := make([]string, 0, len(r.entries))
	for n := range r.entries {
		names = append(names, n)
	}
	slices.Sort(names)
	return names
}

func (r *Registry) entry(name string) *Entry {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.entries[name]
}

// Worker runs the registered jobs from the jobs table: `queue:work`. It
// claims only jobs it has a handler for, so Node, Rust and Go workers
// share one queue, each running the jobs written for it.
type Worker struct {
	DB   *db.DB
	Jobs *Registry
	// Poll is how often to look for jobs (default 2 s).
	Poll time.Duration
	// Batch is how many due jobs to read at a time (default 5, or
	// Concurrency when that is more).
	Batch int
	// Concurrency is how many jobs run at the same time (default 1).
	Concurrency int
	// Defaults apply to jobs that don't set their own (OptionsFromEnv).
	Defaults Options
	Log      *slog.Logger
	// Random is the jitter source (default math/rand).
	Random func() float64

	lastReclaim, lastPrune time.Time
}

func (w *Worker) log() *slog.Logger {
	if w.Log == nil {
		return slog.Default()
	}
	return w.Log
}

func names(r *Registry) []any {
	out := []any{}
	for _, n := range r.Names() {
		out = append(out, n)
	}
	return out
}

// due are the pending jobs this worker handles that may run now, oldest
// first.
func (w *Worker) due(ctx context.Context, delays bool) ([]db.Row, error) {
	pending := func() *db.Query {
		return w.DB.Table("jobs").Where("status", "pending").WhereIn("job", names(w.Jobs))
	}
	batch := int64(w.Batch)
	if !delays {
		return pending().OrderBy("id", db.Asc).Limit(batch).Get(ctx)
	}
	rows, err := pending().WhereNull("available_at").OrderBy("id", db.Asc).Limit(batch).Get(ctx)
	if err != nil {
		return nil, err
	}
	later, err := pending().WhereOp("available_at", "<=", db.NowISO()).OrderBy("id", db.Asc).Limit(batch).Get(ctx)
	if err != nil {
		return nil, err
	}
	rows = append(rows, later...)
	id := func(r db.Row) int64 { v, _ := r.Get("id"); n, _ := db.Int64(v); return n }
	slices.SortFunc(rows, func(a, b db.Row) int { return int(id(a) - id(b)) })
	if len(rows) > w.Batch {
		rows = rows[:w.Batch]
	}
	return rows, nil
}

// ReclaimStale puts this worker's processing jobs with no heartbeat for 5
// minutes back on the queue, the lost run counting as an attempt, and
// returns their ids.
func (w *Worker) ReclaimStale(ctx context.Context) ([]any, error) {
	stale, err := w.DB.Table("jobs").Where("status", "processing").WhereIn("job", names(w.Jobs)).
		WhereOp("updated_at", "<", db.ISO(clock.Now().Add(-staleAfter))).
		OrderBy("id", db.Asc).Limit(maintenanceRows).Get(ctx)
	if err != nil {
		return nil, err
	}
	var reclaimed []any
	for _, job := range stale {
		id, _ := job.Get("id")
		attemptsValue, _ := job.Get("attempts")
		attempts, _ := db.Int64(attemptsValue)
		// Check-and-set: if another worker reclaimed it first, nothing changes.
		n, err := w.DB.Table("jobs").Where("id", id).Where("status", "processing").
			TouchUpdate(ctx, ordered.New("status", "pending", "attempts", attempts+1, "error", ReclaimedError))
		if err != nil {
			return reclaimed, err
		}
		if n == 1 {
			reclaimed = append(reclaimed, id)
		}
	}
	return reclaimed, nil
}

// PruneDone deletes this worker's done jobs older than days days, a batch
// at a time, and returns how many.
func (w *Worker) PruneDone(ctx context.Context, days float64) (int64, error) {
	if days <= 0 {
		return 0, nil
	}
	cutoff := db.ISO(clock.Now().Add(-time.Duration(days * float64(24*time.Hour))))
	var total int64
	for {
		ids, err := w.DB.Table("jobs").Where("status", "done").WhereIn("job", names(w.Jobs)).
			WhereOp("updated_at", "<", cutoff).OrderBy("id", db.Asc).Limit(maintenanceRows).Pluck(ctx, "id")
		if err != nil || len(ids) == 0 {
			return total, err
		}
		n, err := w.DB.Table("jobs").WhereIn("id", ids).Where("status", "done").Delete(ctx)
		total += n
		if err != nil || len(ids) < maintenanceRows {
			return total, err
		}
	}
}

// idText is String(id) in JavaScript, for log lines.
func idText(id any) string {
	switch v := id.(type) {
	case string:
		return v
	case nil:
		return "null"
	}
	if f, ok := ordered.Number(id); ok {
		return ordered.FormatNumber(f)
	}
	return fmt.Sprint(id)
}

func jsIDs(ids []any) string {
	out := make([]string, len(ids))
	for i, id := range ids {
		out[i] = idText(id)
	}
	return strings.Join(out, ", #")
}

func (w *Worker) maintain(ctx context.Context) {
	now := clock.Now()
	if now.Sub(w.lastReclaim) >= reclaimEvery {
		w.lastReclaim = now
		ids, err := w.ReclaimStale(ctx)
		if err != nil {
			w.log().Error("Queue maintenance error: " + err.Error())
		} else if len(ids) > 0 {
			w.log().Warn(fmt.Sprintf("Put %d job(s) whose worker stopped back on the queue: #%s", len(ids), jsIDs(ids)))
		}
	}
	if now.Sub(w.lastPrune) >= pruneEvery {
		w.lastPrune = now
		days := w.Defaults.KeepDoneDays
		n, err := w.PruneDone(ctx, days)
		if err != nil {
			w.log().Error("Queue maintenance error: " + err.Error())
		} else if n > 0 {
			w.log().Info(fmt.Sprintf("Deleted %d finished job(s) older than %s day(s)", n, ordered.FormatNumber(days)))
		}
	}
}

// attempt runs the handler with the timeout, turning a panic into an
// error.
func attempt(ctx context.Context, h Handler, job *Job, timeout time.Duration) error {
	run := func(ctx context.Context) (err error) {
		defer func() {
			if p := recover(); p != nil {
				err = fmt.Errorf("the job panicked: %v", p)
			}
		}()
		return h(ctx, job)
	}
	if timeout <= 0 {
		return run(ctx)
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- run(ctx) }()
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		return fmt.Errorf("Job timed out after %ss", ordered.FormatNumber(timeout.Seconds()))
	}
}

func (w *Worker) runJob(ctx context.Context, row db.Row, delays bool) error {
	id, _ := row.Get("id")
	name, _ := row.String("job")
	attemptsValue, _ := row.Get("attempts")
	attempts, _ := db.Int64(attemptsValue)
	entry := w.Jobs.entry(name)
	if entry == nil {
		return nil
	}
	o := entry.options(w.Defaults)
	job := &Job{ID: id, Name: name, Attempt: int(attempts) + 1, Tries: o.Tries}
	text, _ := row.String("payload")
	payload, payloadErr := ordered.Decode([]byte(text))
	job.Payload = payload
	what := fmt.Sprintf("Job #%s (%s)", idText(id), name)
	jobs := func() *db.Query { return w.DB.Table("jobs").Where("id", id) }
	// The job as a span: part of the trace of the request that queued it,
	// when the jobs table keeps that (the traceparent column).
	parent, _ := row.String("traceparent")
	ctx, span := trace.StartKind(ctx, trace.Consumer, parent, "job "+name, "messaging.system", "tylix",
		"messaging.operation.name", "process", "messaging.destination.name", name, "messaging.message.id", idText(id), "tylix.job.attempt", job.Attempt)
	defer span.End()
	// Jobs rows are written even when the worker is stopping.
	write := context.WithoutCancel(ctx)

	// Reclaimed from a worker that stopped, with no attempts left: the lost
	// run was its last.
	if int(attempts) >= o.Tries {
		message, _ := row.String("error")
		if message == "" {
			message = ReclaimedError
		}
		if _, err := jobs().TouchUpdate(write, ordered.New("status", "failed", "attempts", attempts, "error", message)); err != nil {
			return err
		}
		w.log().Error(fmt.Sprintf("%s failed after %d attempt(s): %s", what, attempts, message))
		if entry.failed != nil {
			job.Attempt = int(attempts)
			w.callFailed(write, entry, job, errors.New(message))
		}
		return nil
	}
	if o.Tries > 1 {
		w.log().Info(fmt.Sprintf("%s started (attempt %d of %d)", what, job.Attempt, o.Tries))
	} else {
		w.log().Info(what + " started")
	}
	started := time.Now()
	// Other workers can tell this job is still running from updated_at.
	beat, stopBeat := context.WithCancel(write)
	go func() {
		tick := time.NewTicker(heartbeatEvery)
		defer tick.Stop()
		for {
			select {
			case <-beat.Done():
				return
			case <-tick.C:
				if _, err := jobs().Where("status", "processing").TouchUpdate(beat, ordered.New()); err != nil && beat.Err() == nil {
					w.log().Warn(what + " heartbeat failed: " + err.Error())
				}
			}
		}
	}()
	var err error
	if payloadErr != nil {
		err = fmt.Errorf("The payload isn't JSON: %v", payloadErr)
	} else {
		err = attempt(write, entry.handler, job, o.Timeout)
	}
	stopBeat()
	span.Fail(err)
	if err == nil {
		if _, err := jobs().TouchUpdate(write, ordered.New("status", "done", "attempts", job.Attempt, "error", nil)); err != nil {
			return err
		}
		w.log().Info(fmt.Sprintf("%s done in %ss", what, ordered.FormatNumber(math.Round(time.Since(started).Seconds()))))
		return nil
	}
	var permanent *PermanentError
	if !errors.As(err, &permanent) && job.Attempt < o.Tries {
		random := rand.Float64
		if w.Random != nil {
			random = w.Random
		}
		delay := o.BackoffSeconds(job.Attempt, random())
		values := ordered.New("status", "pending", "attempts", job.Attempt, "error", err.Error())
		if delays {
			values.Set("available_at", db.ISO(clock.Now().Add(time.Duration(delay*float64(time.Second)))))
		}
		if _, err := jobs().TouchUpdate(write, values); err != nil {
			return err
		}
		if delays && delay > 0 {
			w.log().Warn(fmt.Sprintf("%s failed, retrying in %ss: %s", what, ordered.FormatNumber(math.Round(delay)), err))
		} else {
			w.log().Warn(fmt.Sprintf("%s failed, retrying: %s", what, err))
		}
		return nil
	}
	if _, dbErr := jobs().TouchUpdate(write, ordered.New("status", "failed", "attempts", job.Attempt, "error", err.Error())); dbErr != nil {
		return dbErr
	}
	if job.Attempt > 1 {
		w.log().Error(fmt.Sprintf("%s failed after %d attempts: %s", what, job.Attempt, err))
	} else {
		w.log().Error(fmt.Sprintf("%s failed: %s", what, err))
	}
	if entry.failed != nil {
		w.callFailed(write, entry, job, err)
	}
	return nil
}

func (w *Worker) callFailed(ctx context.Context, entry *Entry, job *Job, err error) {
	defer func() {
		if p := recover(); p != nil {
			w.log().Error(fmt.Sprintf("Job #%s (%s) failed() hook panicked: %v", idText(job.ID), job.Name, p))
		}
	}()
	entry.failed(ctx, job, err)
}

// Run works until ctx is done; the running jobs finish first. It returns
// an error only when the jobs table can't be read at start.
//
// While there are jobs it takes the next ones at once. With none left it
// looks again after Poll, or as soon as one is dispatched on PostgreSQL
// (LISTEN/NOTIFY).
func (w *Worker) Run(ctx context.Context) error {
	if w.Poll <= 0 {
		w.Poll = 2 * time.Second
	}
	if w.Concurrency <= 0 {
		w.Concurrency = 1
	}
	w.Batch = max(w.Batch, 5, w.Concurrency)
	if w.Defaults.Tries == 0 {
		w.Defaults = DefaultOptions()
	}
	columns, err := w.DB.Columns(ctx, "jobs")
	if err != nil {
		return err
	}
	if len(columns) == 0 {
		return errors.New(`there is no jobs table: run "tylix make:queue" (or "tylix make:auth") then "tylix migrate"`)
	}
	delays := slices.Contains(columns, "available_at")
	if !delays {
		w.log().Warn(`The jobs table has no available_at column, so retries run without backoff. Run "tylix make:queue-retries" then "tylix migrate".`)
	}
	wake := make(chan struct{}, 1)
	if w.DB.CanListen() {
		go w.listen(ctx, wake)
	}
	work := context.WithoutCancel(ctx)
	slots := make(chan struct{}, w.Concurrency)
	var running sync.WaitGroup
	defer running.Wait()
	tick := time.NewTicker(w.Poll)
	defer tick.Stop()
	for {
		for w.batch(ctx, work, delays, slots, &running) {
		}
		select {
		case <-ctx.Done():
			return nil
		case <-tick.C:
		case <-wake:
		}
	}
}

// batch starts the jobs that are due, each once a slot is free, and says
// whether there may be more.
func (w *Worker) batch(ctx, work context.Context, delays bool, slots chan struct{}, running *sync.WaitGroup) bool {
	// No use in looking before there is room for one more.
	select {
	case <-ctx.Done():
		return false
	case slots <- struct{}{}:
		<-slots
	}
	w.maintain(work)
	jobs, err := w.due(work, delays)
	if err != nil {
		w.log().Error("Queue polling error: " + err.Error())
		return false
	}
	more := len(jobs) > 0
	for _, row := range jobs {
		select {
		case <-ctx.Done():
			return false
		case slots <- struct{}{}:
		}
		if ctx.Err() != nil {
			<-slots
			return false
		}
		// Claim it: only one worker's update changes a pending job. Not
		// before it can start, so it never waits while it counts as running.
		id, _ := row.Get("id")
		n, err := w.DB.Table("jobs").Where("id", id).Where("status", "pending").TouchUpdate(work, ordered.New("status", "processing"))
		if err != nil {
			w.log().Error("Queue error: " + err.Error())
			more = false // the database is in trouble: wait for the next poll
		}
		if err != nil || n != 1 {
			<-slots
			continue
		}
		running.Go(func() {
			defer func() { <-slots }()
			if err := w.runJob(ctx, row, delays); err != nil {
				w.log().Error("Queue error: " + err.Error())
			}
		})
	}
	return more
}

// listen wakes the worker when a job of its own is dispatched. Polling goes
// on as before, so a lost connection only means a job waits for it.
func (w *Worker) listen(ctx context.Context, wake chan<- struct{}) {
	for wait := time.Second; ; wait = min(2*wait, 30*time.Second) {
		_ = w.DB.Listen(ctx, notifyChannel, func() { wait = time.Second }, func(job string) {
			if w.Jobs.entry(job) == nil {
				return
			}
			select {
			case wake <- struct{}{}:
			default: // it is about to look anyway
			}
		})
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
	}
}
