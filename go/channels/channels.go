// Package channels is realtime messages to browsers over WebSockets, as
// @tylix/core's broadcast() and ChannelServer (`tylix channels:work`) do
// them.
//
//   - Broadcast sends to everyone on a channel from anywhere (a route, a
//     job). The message goes through the app's store (topic "channels",
//     {channel, data, from}), so whichever channel server runs, Node, Rust
//     or Go, delivers it.
//
//   - Server is a channel server with Node's protocol: ws://host:6001/<channel>,
//     JSON messages, close 1008 for an unknown channel. useChannel() in a
//     page connects to it unchanged.
//
//     chans := channels.New()
//     chans.Channel("chat").Relay() // every message to everyone on "chat"
//     chans.Channel("presence").OnConnect(func(c *channels.Client, s *channels.Server) { ... })
package channels

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"go.tylix.dev/ordered"
	"go.tylix.dev/store"
)

// Topic is the store topic channel messages travel on (CHANNEL_TOPIC).
const Topic = "channels"

// Broadcast sends data (any JSON value) to everyone on channel, through
// the app's store. It needs a shared store (database or redis) when the
// channel server is another process, which `tylix channels:work` is.
func Broadcast(ctx context.Context, s *store.Store, channel string, data any) error {
	return s.Publish(ctx, Topic, ordered.New("channel", channel, "data", data, "from", "app"))
}

// Client is one connected browser.
type Client struct {
	// ID is unique on this server.
	ID      uint64
	Channel string
	// Request is the upgrade request (headers, cookies, query).
	Request *http.Request
	send    chan []byte
	closed  chan struct{}
	once    sync.Once
}

// Send sends data (as JSON) to this client only. A client that doesn't
// keep up (256 messages behind) loses messages rather than slowing the
// others.
func (c *Client) Send(data any) {
	text, err := ordered.Marshal(data)
	if err != nil {
		return
	}
	c.push(text)
}

func (c *Client) push(text []byte) {
	select {
	case <-c.closed:
	case c.send <- text:
	default:
	}
}

func (c *Client) close() { c.once.Do(func() { close(c.closed) }) }

// Hook is a connect or disconnect handler.
type Hook func(c *Client, s *Server)

// MessageHook gets each message a client sends, parsed (malformed JSON is
// ignored).
type MessageHook func(c *Client, data any, s *Server)

// Channel is one channel's handlers.
type Channel struct {
	name                    string
	authorize               func(r *http.Request) bool
	onConnect, onDisconnect Hook
	onMessage               MessageHook
}

// Authorize decides who may join, from the upgrade request (cookies,
// headers, query): false closes the connection with 1008 "Not allowed".
func (ch *Channel) Authorize(f func(r *http.Request) bool) *Channel { ch.authorize = f; return ch }

// OnConnect runs when a client joins.
func (ch *Channel) OnConnect(h Hook) *Channel { ch.onConnect = h; return ch }

// OnMessage runs for each message a client sends.
func (ch *Channel) OnMessage(h MessageHook) *Channel { ch.onMessage = h; return ch }

// OnDisconnect runs when a client leaves.
func (ch *Channel) OnDisconnect(h Hook) *Channel { ch.onDisconnect = h; return ch }

// Relay sends every message a client sends to everyone on the channel
// (what `tylix make:channel` generates).
func (ch *Channel) Relay() *Channel {
	name := ch.name
	return ch.OnMessage(func(_ *Client, data any, s *Server) { s.Broadcast(name, data) })
}

// Channels are the channels an app serves.
type Channels struct {
	mu       sync.Mutex
	channels map[string]*Channel
}

// New is an empty set of channels.
func New() *Channels { return &Channels{channels: map[string]*Channel{}} }

// Channel registers name (served at /<name>) and returns it for its
// handlers.
func (cs *Channels) Channel(name string) *Channel {
	cs.mu.Lock()
	defer cs.mu.Unlock()
	if ch, ok := cs.channels[name]; ok {
		return ch
	}
	ch := &Channel{name: name}
	cs.channels[name] = ch
	return ch
}

// Names are the channel names, sorted.
func (cs *Channels) Names() []string {
	cs.mu.Lock()
	defer cs.mu.Unlock()
	names := make([]string, 0, len(cs.channels))
	for n := range cs.channels {
		names = append(names, n)
	}
	slices.Sort(names)
	return names
}

func (cs *Channels) get(name string) *Channel {
	cs.mu.Lock()
	defer cs.mu.Unlock()
	return cs.channels[name]
}

// The same limits on the Node, Rust and Go channel servers:
//
//   - A message from a browser of more than MaxPayload bytes (64 KiB, or
//     CHANNELS_MAX_PAYLOAD) closes its connection with 1009.
//   - Every Heartbeat (30 s) each connection is pinged; one that doesn't
//     answer within the next Heartbeat is closed.
//   - A client 256 messages behind misses messages (Client.Send).
//   - Channel.Authorize decides who may join.
//   - A handler that panics is logged, and its connection goes on.
const (
	DefaultMaxPayload = 64 << 10
	DefaultHeartbeat  = 30 * time.Second
)

// MaxPayloadFromEnv is CHANNELS_MAX_PAYLOAD (bytes) from get, or
// DefaultMaxPayload.
func MaxPayloadFromEnv(get func(string) string) (int64, error) {
	raw := strings.TrimSpace(get("CHANNELS_MAX_PAYLOAD"))
	if raw == "" {
		return DefaultMaxPayload, nil
	}
	n, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || n <= 0 {
		return 0, fmt.Errorf("CHANNELS_MAX_PAYLOAD must be a whole number of bytes above 0, got %q.", raw)
	}
	return n, nil
}

// Server is a running channel server.
type Server struct {
	// MaxPayload is the largest message a browser may send, in bytes.
	MaxPayload int64
	// Heartbeat is how often connections are pinged.
	Heartbeat time.Duration

	id       string
	channels *Channels
	store    *store.Store
	log      *slog.Logger
	next     atomic.Uint64

	mu      sync.Mutex
	clients map[string]map[uint64]*Client
}

// NewServer is a channel server for channels. With a store, broadcasts
// from the app and from other channel servers reach its clients, and its
// own reach theirs.
func NewServer(channels *Channels, s *store.Store, log *slog.Logger) *Server {
	b := make([]byte, 12)
	_, _ = rand.Read(b)
	if log == nil {
		log = slog.Default()
	}
	return &Server{
		MaxPayload: DefaultMaxPayload,
		Heartbeat:  DefaultHeartbeat,
		id:         "go-" + hex.EncodeToString(b),
		channels:   channels,
		store:      s,
		log:        log,
		clients:    map[string]map[uint64]*Client{},
	}
}

// Broadcast sends to this server's clients on channel, and through the
// store to the clients of every other channel server.
func (s *Server) Broadcast(channel string, data any) {
	text, err := ordered.Marshal(data)
	if err != nil {
		return
	}
	s.deliver(channel, text)
	if s.store == nil {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := s.store.Publish(ctx, Topic, ordered.New("channel", channel, "data", data, "from", s.id)); err != nil {
			s.log.Error("[tylix] Could not relay a channel message: " + err.Error())
		}
	}()
}

// Count is the number of clients on channel connected to this server.
func (s *Server) Count(channel string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.clients[channel])
}

func (s *Server) deliver(channel string, text []byte) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, c := range s.clients[channel] {
		c.push(text)
	}
}

// relay delivers broadcast() messages from the app and from other channel
// servers to this server's clients.
func (s *Server) relay(ctx context.Context, sub *store.Subscription) {
	defer sub.Close()
	for {
		select {
		case <-ctx.Done():
			return
		case message := <-sub.C:
			obj, ok := message.(*ordered.Object)
			if !ok {
				continue
			}
			channel, ok := obj.String("channel")
			if !ok {
				continue
			}
			if from, _ := obj.String("from"); from == s.id {
				continue
			}
			data, _ := obj.Get("data")
			text, err := ordered.Marshal(data)
			if err != nil {
				continue
			}
			s.deliver(channel, text)
		}
	}
}

// handle runs one of a channel's handlers. A panic is logged and goes no
// further: the client is still taken off the channel when it leaves.
func (s *Server) handle(event, channel string, hook func()) {
	defer func() {
		if p := recover(); p != nil {
			s.log.Error(fmt.Sprintf("[tylix] %s on channel %q panicked: %v", event, channel, p))
		}
	}()
	hook()
}

// unknownChannel is a close reason, which holds 123 bytes at most: a long
// name is left out.
func unknownChannel(name string) string {
	if len(name) > 100 {
		return "Unknown channel"
	}
	return `Unknown channel "` + name + `"`
}

// ServeHTTP upgrades a request to a WebSocket on the channel its path
// names (url.pathname.slice(1), as Node reads it).
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		// Pages on the app's port connect here from another origin, as
		// with Node's ws server, which checks no origin.
		InsecureSkipVerify: true,
		CompressionMode:    websocket.CompressionDisabled,
	})
	if err != nil {
		return
	}
	name := strings.TrimPrefix(r.URL.Path, "/")
	ch := s.channels.get(name)
	if ch == nil {
		_ = conn.Close(websocket.StatusPolicyViolation, unknownChannel(name))
		return
	}
	if ch.authorize != nil {
		allowed := false
		s.handle("Authorize", name, func() { allowed = ch.authorize(r) })
		if !allowed {
			_ = conn.Close(websocket.StatusPolicyViolation, "Not allowed")
			return
		}
	}
	conn.SetReadLimit(s.MaxPayload)
	c := &Client{ID: s.next.Add(1), Channel: name, Request: r, send: make(chan []byte, 256), closed: make(chan struct{})}
	s.mu.Lock()
	if s.clients[name] == nil {
		s.clients[name] = map[uint64]*Client{}
	}
	s.clients[name][c.ID] = c
	s.mu.Unlock()

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	// Heartbeat: a connection that doesn't answer a ping in time is gone.
	go func() {
		ticker := time.NewTicker(s.Heartbeat)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				pctx, pcancel := context.WithTimeout(ctx, s.Heartbeat)
				err := conn.Ping(pctx)
				pcancel()
				if err != nil {
					cancel()
					return
				}
			}
		}
	}()
	go func() {
		for {
			select {
			case <-ctx.Done():
				return
			case <-c.closed:
				return
			case text := <-c.send:
				wctx, wcancel := context.WithTimeout(ctx, 30*time.Second)
				err := conn.Write(wctx, websocket.MessageText, text)
				wcancel()
				if err != nil {
					cancel()
					return
				}
			}
		}
	}()
	if ch.onConnect != nil {
		s.handle("OnConnect", name, func() { ch.onConnect(c, s) })
	}
	for {
		_, raw, err := conn.Read(ctx)
		if err != nil {
			break
		}
		data, err := ordered.Decode(raw)
		if err != nil {
			continue // malformed: ignored rather than ending the connection
		}
		if ch.onMessage != nil {
			s.handle("OnMessage", name, func() { ch.onMessage(c, data, s) })
		}
	}
	c.close()
	s.mu.Lock()
	delete(s.clients[name], c.ID)
	if len(s.clients[name]) == 0 {
		delete(s.clients, name)
	}
	s.mu.Unlock()
	if ch.onDisconnect != nil {
		s.handle("OnDisconnect", name, func() { ch.onDisconnect(c, s) })
	}
	_ = conn.CloseNow()
}

// Serve listens on port (0: any free one) until ctx is done. onListen
// gets the port bound.
func (s *Server) Serve(ctx context.Context, port int, onListen func(port int)) error {
	if s.store != nil && !s.store.IsShared() {
		s.log.Warn("STORE_DRIVER=memory: broadcast() from the app cannot reach this channel server. Use database or redis.")
	}
	if s.store != nil {
		sub, err := s.store.Subscribe(ctx, Topic)
		if err != nil {
			s.log.Error("[tylix] Channel messages from the app can't arrive: " + err.Error())
		} else {
			go s.relay(ctx, sub)
		}
	}
	ln, err := net.Listen("tcp", fmt.Sprintf(":%d", port))
	if err != nil {
		return err
	}
	if onListen != nil {
		onListen(ln.Addr().(*net.TCPAddr).Port)
	}
	srv := &http.Server{Handler: s, ReadHeaderTimeout: 30 * time.Second}
	done := make(chan error, 1)
	go func() { done <- srv.Serve(ln) }()
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
	}
	shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	err = srv.Shutdown(shutdown)
	if errors.Is(err, context.DeadlineExceeded) {
		err = srv.Close()
	}
	return err
}
