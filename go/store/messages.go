package store

import (
	"context"
	"fmt"
	"sync"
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

// ---- database: rows in tylix_events, polled every 250 ms ----

const (
	eventTTL  = time.Minute
	eventPoll = 250 * time.Millisecond
)

func (s *databaseStore) publish(ctx context.Context, channel string, text []byte) error {
	if s.local != nil {
		return s.local.publish(ctx, channel, text)
	}
	if err := s.setup(ctx); err != nil {
		return err
	}
	_, err := s.db.Run(ctx, fmt.Sprintf("INSERT INTO %s (%s, %s, %s) VALUES (?, ?, ?)", s.q("tylix_events"), s.q("channel"), s.q("message"), s.q("created_at")),
		channel, string(text), time.Now().UnixMilli())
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
	go s.poll(last)
	return sub, nil
}

func (s *databaseStore) poll(last int64) {
	query := fmt.Sprintf("SELECT %s, %s, %s FROM %s WHERE %s > ? ORDER BY %s LIMIT 500",
		s.q("id"), s.q("channel"), s.q("message"), s.q("tylix_events"), s.q("id"), s.q("id"))
	tick := time.NewTicker(eventPoll)
	defer tick.Stop()
	for range tick.C {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		rows, err := s.db.All(ctx, query, last)
		cancel()
		if err != nil {
			continue // the database briefly unavailable: next tick
		}
		for _, row := range rows {
			if v, ok := row.Get("id"); ok {
				if id, ok := db.Int64(v); ok {
					last = id
				}
			}
			channel, _ := row.String("channel")
			if !s.hub.has(channel) {
				continue
			}
			message, _ := row.String("message")
			s.hub.deliver(channel, []byte(message))
		}
	}
}
