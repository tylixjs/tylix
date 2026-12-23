package tylix

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"go.tylix.dev/cache"
	"go.tylix.dev/channels"
	"go.tylix.dev/db"
	"go.tylix.dev/queue"
	"go.tylix.dev/store"
	"go.tylix.dev/trace"
)

// Job is one attempt of a queued job, as its handler gets it: the job
// (Name, Payload, Attempt, Tries, Bind) and the app (DB, Mail, Cache,
// Store, Broadcast, Dispatch, Documents) through the embedded Ctx, which
// has no request.
//
//	q.Job("SendInvoice", func(job *tylix.Job) error {
//		var p struct{ InvoiceID int64 `json:"invoiceId"` }
//		if err := job.Bind(&p); err != nil {
//			return queue.Permanent(err) // retrying won't help
//		}
//		_, err := job.Mail().Send(job.Context(), mail.Message{...})
//		return err
//	}).Tries(5).Backoff(queue.List(10, 60, 300))
type Job struct {
	*Ctx
	*queue.Job
}

// JobEntry is a registered job; its methods set its options.
type JobEntry struct {
	entry *queue.Entry
	app   *App
}

// Tries sets the number of attempts in total (default QUEUE_TRIES, 1).
func (e *JobEntry) Tries(n int) *JobEntry { e.entry.Tries(n); return e }

// Backoff sets the wait between attempts: queue.Fixed(30),
// queue.List(10, 60, 300) or queue.Exponential().
func (e *JobEntry) Backoff(b queue.Backoff) *JobEntry { e.entry.Backoff(b); return e }

// MaxBackoff caps the wait, in seconds (default 3600).
func (e *JobEntry) MaxBackoff(seconds float64) *JobEntry { e.entry.MaxBackoff(seconds); return e }

// Timeout sets how long an attempt may take; a slower one fails.
func (e *JobEntry) Timeout(d time.Duration) *JobEntry { e.entry.Timeout(d); return e }

// Failed runs once, after the last attempt failed.
func (e *JobEntry) Failed(f func(job *Job, err error)) *JobEntry {
	app := e.app
	e.entry.Failed(func(ctx context.Context, j *queue.Job, err error) {
		f(&Job{Ctx: app.workerCtx(ctx), Job: j}, err)
	})
	return e
}

// Jobs are the jobs this app's worker runs (`tylix queue:work`).
type Jobs struct {
	app *App
	reg *queue.Registry
}

// Job registers the handler for jobs named name (what Dispatch is given).
// The worker claims only the jobs it has handlers for, so Node's worker
// (app/jobs) and this one share the queue.
func (q *Jobs) Job(name string, handler func(job *Job) error) *JobEntry {
	app := q.app
	entry := q.reg.Register(name, func(ctx context.Context, j *queue.Job) error {
		return handler(&Job{Ctx: app.workerCtx(ctx), Job: j})
	})
	return &JobEntry{entry: entry, app: app}
}

// Seeders are what `tylix db:seed` runs, in the order registered.
type Seeders struct {
	names []string
	run   map[string]func(c *Ctx) error
}

// Seeder registers a seeder. `tylix db:seed` runs every seeder in order;
// `tylix db:seed --class <name>` runs one. Registering a name again
// replaces it.
func (s *Seeders) Seeder(name string, fn func(c *Ctx) error) *Seeders {
	if s.run == nil {
		s.run = map[string]func(c *Ctx) error{}
	}
	if _, ok := s.run[name]; !ok {
		s.names = append(s.names, name)
	}
	s.run[name] = fn
	return s
}

// Names are the seeders in order.
func (s *Seeders) Names() []string { return append([]string(nil), s.names...) }

// Schedule is what `tylix schedule:work` runs, in the server's local time.
type Schedule struct {
	tasks []*task
}

type task struct {
	name         string
	every        time.Duration // 0: daily
	hour, minute int
	run          func(c *Ctx) error
	last         time.Time
	lastDay      string
}

// parseInterval reads "30s", "5m" or "1h", as Node's scheduler.every().
func parseInterval(text string) (time.Duration, bool) {
	if len(text) < 2 {
		return 0, false
	}
	unit := map[byte]time.Duration{'s': time.Second, 'm': time.Minute, 'h': time.Hour}[text[len(text)-1]]
	digits := text[:len(text)-1]
	if unit == 0 || strings.TrimLeft(digits, "0123456789") != "" {
		return 0, false
	}
	n, err := strconv.ParseInt(digits, 10, 64)
	if err != nil || n <= 0 {
		return 0, false
	}
	return time.Duration(n) * unit, true
}

// Every runs fn every interval ("30s", "5m", "1h"), first at the first
// check after start. It panics on an interval it can't read, so a typo
// stops the app at startup.
func (s *Schedule) Every(interval, name string, fn func(c *Ctx) error) *Schedule {
	d, ok := parseInterval(interval)
	if !ok {
		panic(fmt.Sprintf("Invalid interval %q for task %q: expected e.g. \"30s\", \"5m\", \"1h\".", interval, name))
	}
	s.tasks = append(s.tasks, &task{name: name, every: d, run: fn})
	return s
}

// Daily runs fn once a day at time ("03:00", server local time). It panics
// on a time it can't read.
func (s *Schedule) Daily(at, name string, fn func(c *Ctx) error) *Schedule {
	h, m, ok := strings.Cut(strings.TrimSpace(at), ":")
	hour, err1 := strconv.Atoi(h)
	minute, err2 := strconv.Atoi(m)
	if !ok || err1 != nil || err2 != nil || hour < 0 || hour > 23 || minute < 0 || minute > 59 {
		panic(fmt.Sprintf("Invalid time %q for task %q: expected \"HH:MM\", e.g. \"03:00\".", at, name))
	}
	s.tasks = append(s.tasks, &task{name: name, hour: hour, minute: minute, run: fn})
	return s
}

func intervalText(d time.Duration) string {
	s := int64(d / time.Second)
	switch {
	case s%3600 == 0:
		return fmt.Sprintf("%dh", s/3600)
	case s%60 == 0:
		return fmt.Sprintf("%dm", s/60)
	}
	return fmt.Sprintf("%ds", s)
}

// Describe is "<name> (every 5m)" / "<name> (daily 03:00)" per task.
func (s *Schedule) Describe() []string {
	out := []string{}
	for _, t := range s.tasks {
		if t.every > 0 {
			out = append(out, fmt.Sprintf("%s (every %s)", t.name, intervalText(t.every)))
		} else {
			out = append(out, fmt.Sprintf("%s (daily %02d:%02d)", t.name, t.hour, t.minute))
		}
	}
	return out
}

// due are the tasks due at this check (marked as run).
func (s *Schedule) due(now time.Time) []*task {
	var out []*task
	for _, t := range s.tasks {
		if t.every > 0 {
			if t.last.IsZero() || now.Sub(t.last) >= t.every {
				t.last = now
				out = append(out, t)
			}
			continue
		}
		day := now.Format("2006-01-02")
		if now.Hour() == t.hour && now.Minute() == t.minute && t.lastDay != day {
			t.lastDay = day
			out = append(out, t)
		}
	}
	return out
}

// Jobs registers the jobs `tylix queue:work` runs.
func (a *App) Jobs(fn func(q *Jobs)) *App {
	if a.jobs == nil {
		a.jobs = &Jobs{app: a, reg: queue.NewRegistry()}
	}
	fn(a.jobs)
	return a
}

// Channels registers the channels `tylix channels:work` serves (Node's
// protocol: ws://host:CHANNELS_PORT/<name>).
//
//	app.Channels(func(c *channels.Channels) { c.Channel("chat").Relay() })
func (a *App) Channels(fn func(c *channels.Channels)) *App {
	if a.channels == nil {
		a.channels = channels.New()
	}
	fn(a.channels)
	return a
}

// Seeders registers what `tylix db:seed` runs.
func (a *App) Seeders(fn func(s *Seeders)) *App {
	fn(&a.seeders)
	return a
}

// Schedule registers what `tylix schedule:work` runs.
func (a *App) Schedule(fn func(s *Schedule)) *App {
	fn(&a.schedule)
	return a
}

// workerCtx is a Ctx with no request, for jobs, seeders and tasks: the
// app's database, mail, cache, store and documents.
func (a *App) workerCtx(ctx context.Context) *Ctx {
	return &Ctx{ctx: ctx, srv: a.workerServer, status: 200, header: map[string][]string{}}
}

// prepareWorker builds what a binary command needs: the services, and a
// server value Ctx reads them from.
func (a *App) prepareWorker() (*slog.Logger, error) {
	if len(a.errs) > 0 {
		return nil, errors.New(strings.Join(a.errs, "\n"))
	}
	logger := a.logger
	if logger == nil {
		logger = Logging(a.env, a.config.Production)
	}
	if err := a.buildServices(logger); err != nil {
		return nil, err
	}
	a.workerServer = &server{services: a.services, documents: a.Documents(), config: a.config, log: logger, router: &a.router}
	return logger, nil
}

// Cache is the app cache (in the store, shared with every other process
// of the app, Node's included).
func (c *Ctx) Cache() *cache.Cache {
	if c.srv == nil || c.srv.services == nil {
		return nil
	}
	return c.srv.services.cache
}

// Store is the app's store (STORE_DRIVER): values with expiry, counters
// and messages, shared by every process of the app.
func (c *Ctx) Store() *store.Store {
	if c.srv == nil || c.srv.services == nil {
		return nil
	}
	return c.srv.services.store
}

// Broadcast sends data to everyone on channel, whichever process (Node,
// Rust or Go) runs the channel server.
func (c *Ctx) Broadcast(channel string, data any) error {
	s := c.Store()
	if s == nil {
		return errors.New("tylix: Broadcast needs the app's store")
	}
	return channels.Broadcast(c.Context(), s, channel, data)
}

// Dispatch queues a job (run by whichever worker has a handler for it),
// after delay when one is given. It returns the job's row.
func (c *Ctx) Dispatch(job string, payload any, delay ...time.Duration) (db.Row, error) {
	d, err := c.database()
	if err != nil {
		return nil, err
	}
	var wait time.Duration
	if len(delay) > 0 {
		wait = delay[0]
	}
	return queue.Dispatch(c.Context(), d, job, payload, wait)
}

func optionValue(args []string, name string) (string, bool) {
	for i, arg := range args {
		if arg == name && i+1 < len(args) {
			return args[i+1], true
		}
		if v, ok := strings.CutPrefix(arg, name+"="); ok {
			return v, true
		}
	}
	return "", false
}

func signalContext() (context.Context, context.CancelFunc) {
	return signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
}

// runCommand runs a binary command and returns the exit code.
func (a *App) runCommand(name string, args []string) int {
	defer trace.Flush()
	fail := func(err error) int {
		fmt.Fprintln(os.Stderr, "✘", err)
		return 1
	}
	switch name {
	case "queue:work":
		if a.jobs == nil || len(a.jobs.reg.Names()) == 0 {
			return fail(errors.New(`this app registers no jobs: add them with App.Jobs(func(q *tylix.Jobs) { q.Job("Name", handler) })`))
		}
		logger, err := a.prepareWorker()
		if err != nil {
			return fail(err)
		}
		poll := 2000
		if v, ok := optionValue(args, "--poll"); ok {
			if n, err := strconv.Atoi(v); err == nil {
				poll = max(n, 50)
			}
		}
		concurrency := queue.ConcurrencyFromEnv(a.env)
		if v, ok := optionValue(args, "--concurrency"); ok {
			n, err := strconv.Atoi(v)
			if err != nil || n < 1 {
				return fail(fmt.Errorf("--concurrency must be a whole number above 0, got %q", v))
			}
			concurrency = min(n, 1000)
		}
		names := a.jobs.reg.Names()
		fmt.Printf("Queue worker running (%d job type(s): %s) — polling every %ss for pending jobs...\n", len(names), strings.Join(names, ", "), strconv.FormatFloat(float64(poll)/1000, 'f', -1, 64))
		if concurrency > 1 {
			fmt.Printf("Up to %d jobs at the same time.\n", concurrency)
		}
		ctx, stop := signalContext()
		defer stop()
		go func() {
			<-ctx.Done()
			fmt.Println("\nFinishing the current job, then stopping...")
		}()
		w := &queue.Worker{Concurrency: concurrency, DB: a.services.db, Jobs: a.jobs.reg, Poll: time.Duration(poll) * time.Millisecond, Batch: 5, Defaults: queue.OptionsFromEnv(a.env), Log: logger}
		if err := w.Run(ctx); err != nil {
			return fail(err)
		}
		return 0
	case "db:seed":
		if len(a.seeders.names) == 0 {
			return fail(errors.New(`this app registers no seeders: add them with App.Seeders(func(s *tylix.Seeders) { s.Seeder("DatabaseSeeder", handler) })`))
		}
		chosen := a.seeders.names
		if only, ok := optionValue(args, "--class"); ok {
			if _, found := a.seeders.run[only]; !found {
				return fail(fmt.Errorf("No seeder named %q. Registered: %s.", only, strings.Join(a.seeders.names, ", ")))
			}
			chosen = []string{only}
		}
		if _, err := a.prepareWorker(); err != nil {
			return fail(err)
		}
		ctx, stop := signalContext()
		defer stop()
		for _, n := range chosen {
			fmt.Printf("Seeding %s...\n", n)
			if err := a.seeders.run[n](a.workerCtx(ctx)); err != nil {
				return fail(fmt.Errorf("%s failed: %w", n, err))
			}
		}
		fmt.Println("✔ Database seeded")
		return 0
	case "schedule:work":
		if len(a.schedule.tasks) == 0 {
			return fail(errors.New(`this app schedules nothing: add tasks with App.Schedule(func(s *tylix.Schedule) { s.Every("5m", "name", handler) })`))
		}
		logger, err := a.prepareWorker()
		if err != nil {
			return fail(err)
		}
		fmt.Printf("Scheduler running (%d task(s): %s) — checking every 30s for due tasks...\n\n", len(a.schedule.tasks), strings.Join(a.schedule.Describe(), ", "))
		ctx, stop := signalContext()
		defer stop()
		a.runSchedule(ctx, logger, 30*time.Second)
		return 0
	case "channels:work":
		if a.channels == nil || len(a.channels.Names()) == 0 {
			return fail(errors.New(`this app registers no channels: add them with App.Channels(func(c *channels.Channels) { c.Channel("name") })`))
		}
		logger, err := a.prepareWorker()
		if err != nil {
			return fail(err)
		}
		port := 6001
		if p, err := strconv.Atoi(strings.TrimSpace(a.env.Get("CHANNELS_PORT"))); err == nil {
			port = p
		}
		ctx, stop := signalContext()
		defer stop()
		srv := channels.NewServer(a.channels, a.services.store, logger)
		if srv.MaxPayload, err = channels.MaxPayloadFromEnv(a.env.Get); err != nil {
			return fail(err)
		}
		err = srv.Serve(ctx, port, func(port int) { fmt.Printf("Channel server listening on ws://localhost:%d\n", port) })
		if err != nil {
			fmt.Fprintln(os.Stderr, "✘ Failed to start the channel server:", err)
			return 1
		}
		return 0
	}
	fmt.Fprintf(os.Stderr, "✘ Unknown command %q. Commands: %s, or none to serve.\n", name, strings.Join(binaryCommands, ", "))
	return 2
}

// runSchedule checks every `every` (30 s, as Node) until ctx is done and
// runs what is due, one task at a time. A failing task is logged; the
// others run.
func (a *App) runSchedule(ctx context.Context, logger *slog.Logger, every time.Duration) {
	tick := time.NewTicker(every)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-tick.C:
			for _, t := range a.schedule.due(now) {
				func() {
					defer func() {
						if p := recover(); p != nil {
							logger.Error(fmt.Sprintf("Scheduled task %q failed: %v", t.name, p))
						}
					}()
					if err := t.run(a.workerCtx(context.WithoutCancel(ctx))); err != nil {
						logger.Error(fmt.Sprintf("Scheduled task %q failed: %s", t.name, err))
					}
				}()
			}
		}
	}
}

// describeLists are the description's jobs, channels, seeders and
// schedule.
func (a *App) describeLists() (jobs, chans, seeders, schedule []any) {
	list := func(names []string) []any {
		out := []any{}
		for _, n := range names {
			out = append(out, n)
		}
		return out
	}
	if a.jobs != nil {
		jobs = list(a.jobs.reg.Names())
	} else {
		jobs = []any{}
	}
	if a.channels != nil {
		chans = list(a.channels.Names())
	} else {
		chans = []any{}
	}
	return jobs, chans, list(a.seeders.names), list(a.schedule.Describe())
}
