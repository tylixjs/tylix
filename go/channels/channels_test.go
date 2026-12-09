package channels

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/tylixjs/tylix/go/ordered"
	"github.com/tylixjs/tylix/go/store"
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
