package store

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"go.tylix.dev/db"
	"go.tylix.dev/ordered"
)

// Subscription is the messages published on one channel from the moment
// Subscribe returned, by any process sharing the store. Close it when
// done.
type Subscription struct {
	// C receives each message (decoded as ordered.Decode reads JSON). It is
	// never closed by the store; stop reading after Close.
	C     <-chan any
	close func()
	once  sync.Once
}

// Close stops the subscription.
func (s *Subscription) Close() {
	s.once.Do(s.close)
}

// hub is this process's subscribers, by channel (full key, prefix
// included). A subscriber that doesn't keep up loses messages rather than
// stopping the others (its buffer holds 256).
type hub struct {
	mu       sync.Mutex
	next     uint64
	channels map[string]map[uint64]chan any
}

func newHub() *hub { return &hub{channels: map[string]map[uint64]chan any{}} }

func (h *hub) add(channel string) *Subscription {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.next++
	id := h.next
	ch := make(chan any, 256)
	if h.channels[channel] == nil {
		h.channels[channel] = map[uint64]chan any{}
	}
	h.channels[channel][id] = ch
	return &Subscription{C: ch, close: func() {
		h.mu.Lock()
		defer h.mu.Unlock()
		delete(h.channels[channel], id)
		if len(h.channels[channel]) == 0 {
			delete(h.channels, channel)
		}
	}}
}

func (h *hub) has(channel string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.channels[channel]) > 0
}

func (h *hub) channelNames() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	out := make([]string, 0, len(h.channels))
	for c := range h.channels {
		out = append(out, c)
	}
	return out
}

// deliver hands a message (JSON text) to every subscriber of channel. Each
// gets its own decoded copy.
func (h *hub) deliver(channel string, text []byte) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, ch := range h.channels[channel] {
		v, err := ordered.Decode(text)
		if err != nil {
			return
		}
		select {
		case ch <- v:
		default: // full: dropped for this subscriber only
		}
	}
}

// ---- memory ----

func (m *memoryStore) publish(_ context.Context, channel string, text []byte) error {
	m.hub.deliver(channel, text)
	return nil
}

func (m *memoryStore) subscribe(_ context.Context, channel string) (*Subscription, error) {
	return m.hub.add(channel), nil
}

// ---- database: rows in tylix_events ----
//
// On PostgreSQL subscribers are told about new rows (LISTEN/NOTIFY, on the
// same channel as the Node and Rust servers); on other databases they poll
// the table.

const (
	eventTTL  = time.Minute
	eventPoll = 250 * time.Millisecond
	// backupPoll is how often the table is read while notifications arrive:
	// for messages of a server that sends none (an older version, during a
	// deploy).
	backupPoll = 5 * time.Second
	eventRows  = 500

	notifyChannel = "tylix_events"
	helloPrefix   = "hello:"
	helloTimeout  = 3 * time.Second
)

func (s *databaseStore) publish(ctx context.Context, channel string, text []byte) error {
	if s.local != nil {
		return s.local.publish(ctx, channel, text)
	}
	if err := s.setup(ctx); err != nil {
		return err
	}
	insert := fmt.Sprintf("INSERT INTO %s (%s, %s, %s) VALUES (?, ?, ?)", s.q("tylix_events"), s.q("channel"), s.q("message"), s.q("created_at"))
	params := []any{channel, string(text), time.Now().UnixMilli()}
	var err error
	if s.db.CanListen() {
		// Sent when the row is committed, with it or not at all.
		_, err = s.db.Get(ctx, fmt.Sprintf("WITH added AS (%s RETURNING %s) SELECT pg_notify('%s', CAST(%s AS TEXT)) AS sent FROM added", insert, s.q("id"), notifyChannel, s.q("id")), params...)
	} else {
		_, err = s.db.Run(ctx, insert, params...)
	}
	if err != nil {
		return err
	}
	// Old messages are deleted now and then, as in Node.
	if s.published.Add(1)%100 == 0 {
		_, err = s.db.Run(ctx, fmt.Sprintf("DELETE FROM %s WHERE %s < ?", s.q("tylix_events"), s.q("created_at")), time.Now().Add(-eventTTL).UnixMilli())
	}
	return err
}

func (s *databaseStore) subscribe(ctx context.Context, channel string) (*Subscription, error) {
	if s.local != nil {
		return s.local.subscribe(ctx, channel)
	}
	if err := s.setup(ctx); err != nil {
		return nil, err
	}
	sub := s.hub.add(channel)
	s.pollerMu.Lock()
	defer s.pollerMu.Unlock()
	if s.polling {
		return sub, nil
	}
	// Start from the newest message: only new ones arrive.
	row, err := s.db.Get(ctx, fmt.Sprintf("SELECT MAX(%s) AS %s FROM %s", s.q("id"), s.q("last"), s.q("tylix_events")))
	if err != nil {
		sub.Close()
		return nil, err
	}
	var last int64
	if row != nil {
		v, _ := row.Get("last")
		last, _ = db.Int64(v)
	}
	s.polling = true
	go s.read(last)
	return sub, nil
}

// wake is what the listener tells the reader: a message's id, or that
// notifications started (up) or stopped (down) arriving.
type wake struct {
	id       int64
	up, down bool
}

// read delivers messages newer than last, as they come.
func (s *databaseStore) read(last int64) {
	every := s.pollEvery
	tick := time.NewTicker(every)
	defer tick.Stop()
	r := eventReader{s: s, last: last, delivered: map[int64]bool{}}
	wakes := make(chan wake, 1024)
	if s.db.CanListen() {
		go s.listen(wakes)
	}
	handle := func(w wake) {
		switch {
		case w.up:
			tick.Reset(s.backupPollEvery)
		case w.down:
			tick.Reset(s.pollEvery)
		case w.id <= r.last && !r.delivered[w.id]:
			r.late = append(r.late, w.id)
		}
	}
	for {
		select {
		case <-tick.C:
		case w := <-wakes:
			handle(w)
			// One read for everything announced so far.
			for more := true; more; {
				select {
				case w := <-wakes:
					handle(w)
				default:
					more = false
				}
			}
		}
		r.read()
	}
}

// eventReader reads tylix_events from the last message on.
type eventReader struct {
	s    *databaseStore
	last int64
	// delivered are the ids of the newest messages delivered (order has them
	// oldest first), and late those announced below last: two messages can
	// commit in the other order than their ids.
	delivered map[int64]bool
	order     []int64
	late      []int64
}

func (r *eventReader) read() {
	s := r.s
	columns := fmt.Sprintf("SELECT %s, %s, %s FROM %s WHERE %s", s.q("id"), s.q("channel"), s.q("message"), s.q("tylix_events"), s.q("id"))
	newer := fmt.Sprintf("%s > ? ORDER BY %s LIMIT %d", columns, s.q("id"), eventRows)
	for {
		rows, err := r.all(newer, r.last)
		if err != nil {
			return // the database briefly unavailable: next tick
		}
		for _, row := range rows {
			r.last = max(r.last, r.deliver(row))
		}
		if len(rows) < eventRows {
			break
		}
	}
	for len(r.late) > 0 {
		rows, err := r.all(columns+" = ?", r.late[0])
		if err != nil {
			return
		}
		r.late = r.late[1:]
		for _, row := range rows {
			r.deliver(row)
		}
	}
}

func (r *eventReader) all(query string, id int64) ([]db.Row, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return r.s.db.All(ctx, query, id)
}

func (r *eventReader) deliver(row db.Row) int64 {
	v, _ := row.Get("id")
	id, _ := db.Int64(v)
	if r.delivered[id] {
		return id
	}
	r.delivered[id] = true
	r.order = append(r.order, id)
	if len(r.order) > 2*eventRows {
		delete(r.delivered, r.order[0])
		r.order = r.order[1:]
	}
	channel, _ := row.String("channel")
	if r.s.hub.has(channel) {
		message, _ := row.String("message")
		r.s.hub.deliver(channel, []byte(message))
	}
	return id
}

// listen tells the reader about new messages. Notifications count as
// arriving only once one sent through the app's normal connections came
// back: behind a connection pooler in transaction mode (PgBouncer) LISTEN
// succeeds but nothing ever arrives, and the reader then keeps polling.
func (s *databaseStore) listen(wakes chan<- wake) {
	retry := []time.Duration{1, 2, 5, 10, 30}
	for failures := 0; ; failures++ {
		hello := helloPrefix + rand.Text()
		ctx, cancel := context.WithCancel(context.Background())
		var works, silent atomic.Bool
		err := s.db.Listen(ctx, notifyChannel, func() {
			time.AfterFunc(helloTimeout, func() {
				if !works.Load() {
					silent.Store(true)
					cancel()
				}
			})
			go func() { _, _ = s.db.Get(ctx, "SELECT pg_notify(?, ?) AS sent", notifyChannel, hello) }()
		}, func(payload string) {
			switch {
			case payload == hello:
				works.Store(true)
				failures = 0
				wakes <- wake{up: true}
			case strings.HasPrefix(payload, helloPrefix):
			default:
				if id, err := strconv.ParseInt(payload, 10, 64); err == nil {
					wakes <- wake{id: id}
				}
			}
		})
		cancel()
		if works.Load() {
			wakes <- wake{down: true}
		}
		if errors.Is(err, db.ErrClosed) || silent.Load() {
			// A pooler that drops notifications will go on doing so.
			return
		}
		time.Sleep(retry[min(failures, len(retry)-1)] * s.retryUnit)
	}
}
