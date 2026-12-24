package channels

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"go.tylix.dev/ordered"
	"go.tylix.dev/store"
)

func start(t *testing.T, ctx context.Context, s *store.Store) int {
	t.Helper()
	chans := New()
	chans.Channel("chat").Relay()
	srv := NewServer(chans, s, slog.New(slog.NewTextHandler(io.Discard, nil)))
	ports := make(chan int, 1)
	go func() { _ = srv.Serve(ctx, 0, func(p int) { ports <- p }) }()
	return <-ports
}

func dial(t *testing.T, ctx context.Context, port int, channel string) *websocket.Conn {
	t.Helper()
	c, _, err := websocket.Dial(ctx, fmt.Sprintf("ws://127.0.0.1:%d/%s", port, channel), nil)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func read(t *testing.T, ctx context.Context, c *websocket.Conn) string {
	t.Helper()
	rctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	_, data, err := c.Read(rctx)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func TestTwoServersShareOneStore(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	s := store.Memory("t:") // one process: the hub stands in for the store
	a, b := start(t, ctx, s), start(t, ctx, s)
	ca, cb := dial(t, ctx, a, "chat"), dial(t, ctx, b, "chat")
	defer ca.CloseNow()
	defer cb.CloseNow()
	time.Sleep(100 * time.Millisecond)

	if err := Broadcast(ctx, s, "chat", ordered.New("from", "app")); err != nil {
		t.Fatal(err)
	}
	for _, c := range []*websocket.Conn{ca, cb} {
		if got := read(t, ctx, c); got != `{"from":"app"}` {
			t.Error(got)
		}
	}
	// A client message relayed by server a reaches b's clients once.
	_ = ca.Write(ctx, websocket.MessageText, []byte(`{"n":1}`))
	_ = ca.Write(ctx, websocket.MessageText, []byte(`not json`))
	for _, c := range []*websocket.Conn{ca, cb} {
		if got := read(t, ctx, c); got != `{"n":1}` {
			t.Error(got)
		}
	}
	short, done := context.WithTimeout(ctx, 300*time.Millisecond)
	defer done()
	if _, data, err := cb.Read(short); err == nil {
		t.Errorf("delivered twice: %s", data)
	}

	unknown := dial(t, ctx, a, "nope")
	_, _, err := unknown.Read(ctx)
	if websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
		t.Errorf("close: %v", err)
	}
}

func TestLimitsHeartbeatAndAuthorize(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	chans := New()
	chans.Channel("chat").Relay()
	chans.Channel("team").Authorize(func(r *http.Request) bool {
		c, err := r.Cookie("session")
		return err == nil && c.Value == "ok"
	}).Relay()
	srv := NewServer(chans, nil, slog.New(slog.NewTextHandler(io.Discard, nil)))
	srv.MaxPayload = 1024
	srv.Heartbeat = 50 * time.Millisecond
	ports := make(chan int, 1)
	go func() { _ = srv.Serve(ctx, 0, func(p int) { ports <- p }) }()
	port := <-ports

	// authorize: refused with 1008, allowed in.
	refused := dial(t, ctx, port, "team")
	if _, _, err := refused.Read(ctx); websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
		t.Fatalf("refused: %v", err)
	}
	header := http.Header{"Cookie": {"session=ok"}}
	member, _, err := websocket.Dial(ctx, fmt.Sprintf("ws://127.0.0.1:%d/team", port), &websocket.DialOptions{HTTPHeader: header})
	if err != nil {
		t.Fatal(err)
	}
	defer member.CloseNow()
	// Reading all the time, as a browser does, so pings are answered.
	inbox := make(chan string, 8)
	go func() {
		for {
			_, data, err := member.Read(ctx)
			if err != nil {
				close(inbox)
				return
			}
			inbox <- string(data)
		}
	}()
	next := func() string {
		select {
		case m := <-inbox:
			return m
		case <-time.After(3 * time.Second):
			t.Fatal("no message")
			return ""
		}
	}
	_ = member.Write(ctx, websocket.MessageText, []byte(`{"text":"hi"}`))
	if got := next(); got != `{"text":"hi"}` {
		t.Fatalf("member got %s", got)
	}

	// A message over MaxPayload closes the connection with 1009.
	big := dial(t, ctx, port, "chat")
	_ = big.Write(ctx, websocket.MessageText, []byte(`{"text":"`+strings.Repeat("x", 2000)+`"}`))
	if _, _, err := big.Read(ctx); websocket.CloseStatus(err) != websocket.StatusMessageTooBig {
		t.Fatalf("big: %v", err)
	}

	// A client that reads (and so answers pings) stays; one that never
	// reads stops answering and is dropped.
	quiet := dial(t, ctx, port, "chat")
	defer quiet.CloseNow()
	deadline := time.Now().Add(3 * time.Second)
	for srv.Count("chat") != 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if n := srv.Count("chat"); n != 0 {
		t.Fatalf("a client that never answered pings is still counted (%d)", n)
	}
	time.Sleep(200 * time.Millisecond) // several pings, answered by member's reader
	_ = member.Write(ctx, websocket.MessageText, []byte(`{"text":"still here"}`))
	if got := next(); got != `{"text":"still here"}` {
		t.Fatalf("member after pings got %s", got)
	}

	if n, err := MaxPayloadFromEnv(func(string) string { return "" }); n != DefaultMaxPayload || err != nil {
		t.Errorf("default max payload: %d %v", n, err)
	}
	if _, err := MaxPayloadFromEnv(func(string) string { return "lots" }); err == nil {
		t.Error("CHANNELS_MAX_PAYLOAD=lots accepted")
	}
}

func TestAHandlerThatPanicsEndsNothing(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	chans := New()
	chans.Channel("chat").
		OnConnect(func(*Client, *Server) { panic("connect") }).
		OnMessage(func(_ *Client, data any, s *Server) {
			text, _ := data.(*ordered.Object).String("text")
			s.Broadcast("chat", strings.TrimSpace(text))
		}).
		OnDisconnect(func(*Client, *Server) { panic("disconnect") })
	chans.Channel("team").Authorize(func(*http.Request) bool { panic("authorize") }).Relay()
	srv := NewServer(chans, nil, slog.New(slog.NewTextHandler(io.Discard, nil)))
	ports := make(chan int, 1)
	go func() { _ = srv.Serve(ctx, 0, func(p int) { ports <- p }) }()
	port := <-ports

	c := dial(t, ctx, port, "chat")
	for _, text := range []string{`null`, `[1]`, `{"text":" hi "}`} {
		if err := c.Write(ctx, websocket.MessageText, []byte(text)); err != nil {
			t.Fatal(err)
		}
	}
	if got := read(t, ctx, c); got != `"hi"` {
		t.Error(got)
	}
	_ = c.Close(websocket.StatusNormalClosure, "")
	for i := 0; srv.Count("chat") > 0 && i < 300; i++ {
		time.Sleep(10 * time.Millisecond)
	}
	if n := srv.Count("chat"); n != 0 {
		t.Errorf("%d clients still on the channel", n)
	}

	for path, reason := range map[string]string{
		"team":                    "Not allowed",
		"nope":                    `Unknown channel "nope"`,
		strings.Repeat("a", 5000): "Unknown channel",
	} {
		refused := dial(t, ctx, port, path)
		_, _, err := refused.Read(ctx)
		var closed websocket.CloseError
		if !errors.As(err, &closed) || closed.Code != websocket.StatusPolicyViolation || closed.Reason != reason {
			t.Errorf("%.20s: %v", path, err)
		}
	}
}
