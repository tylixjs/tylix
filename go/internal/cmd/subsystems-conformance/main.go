// Command subsystems-conformance is the subsystems conformance fixture
// (contract/subsystems/fixture) served by Go: the same routes, jobs,
// channels and seeders as its Node files and the Rust example, on the same
// database and store.
//
//	subsystems-conformance --app <dir>                         the server
//	subsystems-conformance queue:work --app <dir> [--poll ms]  the queue worker
//	subsystems-conformance channels:work --app <dir>           the channel server
//	subsystems-conformance db:seed --app <dir> [--class Name]  the seeders
package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"time"

	"github.com/tylixjs/tylix/go/channels"
	"github.com/tylixjs/tylix/go/env"
	"github.com/tylixjs/tylix/go/mail"
	"github.com/tylixjs/tylix/go/ordered"
	"github.com/tylixjs/tylix/go/queue"
	"github.com/tylixjs/tylix/go/tylix"
)

func main() {
	var appDir string
	var rest []string
	args := os.Args[1:]
	for i := 0; i < len(args); i++ {
		if args[i] == "--app" && i+1 < len(args) {
			appDir = args[i+1]
			i++
			continue
		}
		rest = append(rest, args[i])
	}
	if appDir == "" {
		fmt.Fprintln(os.Stderr, "usage: subsystems-conformance [queue:work|channels:work|db:seed] --app <dir>")
		os.Exit(2)
	}
	e, err := env.Load(appDir, "production")
	if err != nil {
		fmt.Fprintln(os.Stderr, "reading .env:", err)
		os.Exit(1)
	}
	tylix.WithEnv(e).AppDir(appDir).
		Routes(routes).
		Jobs(func(q *tylix.Jobs) {
			q.Job("GoEcho", record)
			q.Job("GoFlaky", func(job *tylix.Job) error {
				if err := record(job); err != nil {
					return err
				}
				if job.Attempt == 1 {
					return errors.New("first attempt fails")
				}
				return nil
			}).Tries(3).Backoff(queue.Fixed(0))
			q.Job("GoFails", func(job *tylix.Job) error {
				if err := record(job); err != nil {
					return err
				}
				if job.Attempt == 2 {
					return queue.Permanentf("gave up")
				}
				return errors.New("always fails")
			}).Tries(5).Backoff(queue.Fixed(0))
		}).
		Channels(func(c *channels.Channels) { c.Channel("chat").Relay() }).
		// db:seed: each seeder records itself, so the order shows.
		Seeders(func(s *tylix.Seeders) {
			s.Seeder("First", seeded("First"))
			s.Seeder("Second", seeded("Second"))
		}).
		Args(rest).
		Run()
}

func record(job *tylix.Job) error {
	payload, err := ordered.MarshalString(job.Payload)
	if err != nil {
		return err
	}
	_, err = job.DB().Table("job_results").Create(job.Context(), ordered.New("worker", "go", "job", job.Name, "payload", payload, "attempt", job.Attempt))
	return err
}

func seeded(name string) func(c *tylix.Ctx) error {
	return func(c *tylix.Ctx) error {
		_, err := c.DB().Table("job_results").Create(c.Context(), ordered.New("worker", "go-seeder", "job", name, "payload", "{}", "attempt", 1))
		return err
	}
}

func str(o *ordered.Object, key string) string {
	s, _ := o.String(key)
	return s
}

func num(o *ordered.Object, key string, fallback float64) float64 {
	v, _ := o.Get(key)
	if n, ok := ordered.Number(v); ok {
		return n
	}
	return fallback
}

func value(o *ordered.Object, key string) any {
	v, _ := o.Get(key)
	return v
}

func seconds(n float64) time.Duration { return time.Duration(n * float64(time.Second)) }

// Named is the cache routes' body, as the Rust fixture's Named (the
// description, contract/describe/golden/subsystems.json, is the same).
type Named struct {
	Name  string           `json:"name"`
	Value *json.RawMessage `json:"value"`
	TTL   *float64         `json:"ttl"`
	At    *json.RawMessage `json:"at"`
}

// raw is a JSON value in key order (nil for none or null).
func raw(m *json.RawMessage) any {
	if m == nil {
		return nil
	}
	v, err := ordered.Decode(*m)
	if err != nil {
		return nil
	}
	return v
}

func ttl(n *float64) time.Duration {
	if n == nil {
		return 0
	}
	return seconds(*n)
}

func routes(r *tylix.Router) {
	tylix.PostJSON(r, "/api/cache/set", func(c *tylix.Ctx, b Named) (any, error) {
		if err := c.Cache().Set(c.Context(), b.Name, raw(b.Value), ttl(b.TTL)); err != nil {
			return nil, err
		}
		return ordered.New("ok", true), nil
	})
	tylix.PostJSON(r, "/api/cache/get", func(c *tylix.Ctx, b Named) (any, error) {
		v, err := c.Cache().Get(c.Context(), b.Name)
		return ordered.New("value", v, "has", v != nil), err
	})
	tylix.PostJSON(r, "/api/cache/forget", func(c *tylix.Ctx, b Named) (any, error) {
		return ordered.New("ok", true), c.Cache().Forget(c.Context(), b.Name)
	})
	tylix.PostJSON(r, "/api/cache/clear", func(c *tylix.Ctx, b *ordered.Object) (any, error) {
		n, err := c.Cache().Clear(c.Context(), str(b, "prefix"))
		return ordered.New("cleared", n), err
	})
	tylix.PostJSON(r, "/api/cache/remember", func(c *tylix.Ctx, b Named) (any, error) {
		v, err := c.Cache().RememberValue(c.Context(), b.Name, ttl(b.TTL), func() (any, error) {
			return ordered.New("computedBy", "go", "at", raw(b.At)), nil
		})
		return ordered.New("value", v), err
	})
	tylix.PostJSON(r, "/api/store/increment", func(c *tylix.Ctx, b *ordered.Object) (any, error) {
		n, err := c.Store().Increment(c.Context(), str(b, "key"), int64(num(b, "by", 1)), time.Duration(num(b, "ttlMs", 0))*time.Millisecond)
		return ordered.New("value", n), err
	})
	tylix.PostJSON(r, "/api/dispatch", func(c *tylix.Ctx, b *ordered.Object) (any, error) {
		payload := value(b, "payload")
		if payload == nil {
			payload = ordered.New()
		}
		row, err := c.Dispatch(str(b, "job"), payload, seconds(num(b, "delay", 0)))
		if err != nil {
			return nil, err
		}
		return ordered.New("id", value(row, "id")), nil
	})
	tylix.PostJSON(r, "/api/mail", func(c *tylix.Ctx, b *ordered.Object) (any, error) {
		sent, err := c.Mail().Send(c.Context(), mail.Message{To: []string{str(b, "to")}, Subject: str(b, "subject"), View: str(b, "view"), Data: value(b, "data")})
		if err != nil {
			return nil, err
		}
		return ordered.New("status", sent.Status, "transport", sent.Transport), nil
	})
	tylix.PostJSON(r, "/api/broadcast", func(c *tylix.Ctx, b *ordered.Object) (any, error) {
		return ordered.New("ok", true), c.Broadcast(str(b, "channel"), value(b, "data"))
	})
}
