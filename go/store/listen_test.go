package store

import (
	"context"
	"errors"
	"fmt"
	"os"
	"testing"
	"time"

	"go.tylix.dev/db"
)

// On PostgreSQL (TYLIX_TEST_POSTGRES) messages arrive through LISTEN/NOTIFY:
// polling is far too slow here for the test to pass by it.
func TestPostgresNotifies(t *testing.T) {
	url := os.Getenv("TYLIX_TEST_POSTGRES")
	if url == "" {
		t.Skip("TYLIX_TEST_POSTGRES is not set")
	}
	ctx := context.Background()
	open := func() (*db.DB, *Store) {
		d, err := db.OpenURL(url)
		if err != nil {
			t.Fatal(err)
		}
		s := Database(d, "go:")
		inner := s.driver.(*databaseStore)
		inner.pollEvery, inner.backupPollEvery, inner.retryUnit = time.Minute, time.Minute, 50*time.Millisecond
		return d, s
	}
	one, publisher := open()
	defer one.Close()
	two, subscriber := open()
	sub, err := subscriber.Subscribe(ctx, "chat")
	if err != nil {
		t.Fatal(err)
	}
	const listeners = "FROM pg_stat_activity WHERE query LIKE 'LISTEN%' AND datname = current_database()"
	listening := func(want int64) {
		t.Helper()
		for range 300 {
			row, err := one.Get(ctx, "SELECT COUNT(*) AS n "+listeners)
			if err != nil {
				t.Fatal(err)
			}
			v, _ := row.Get("n")
			if n, _ := db.Int64(v); n == want {
				time.Sleep(100 * time.Millisecond)
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatalf("never %d listening", want)
	}
	next := func(want string) {
		t.Helper()
		select {
		case got := <-sub.C:
			if fmt.Sprint(got) != want {
				t.Fatalf("got %v, not %s", got, want)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("no %s", want)
		}
	}
	publish := func(s *Store, message string) {
		t.Helper()
		if err := s.Publish(ctx, "chat", message); err != nil {
			t.Fatal(err)
		}
	}
	listening(1)
	publish(publisher, "hello")
	next("hello")
	for i := range 200 {
		publish(publisher, fmt.Sprint(i))
	}
	for i := range 200 {
		next(fmt.Sprint(i))
	}
	// Committed after a message with a higher id: it still arrives.
	err = one.Transaction(ctx, func(ctx context.Context) error {
		publish2 := publisher.Publish(ctx, "chat", "older")
		publish(subscriber, "newer")
		next("newer")
		return publish2
	})
	if err != nil {
		t.Fatal(err)
	}
	next("older")
	// The connection is lost: what was sent meanwhile arrives.
	if _, err := one.Get(ctx, "SELECT COUNT(pg_terminate_backend(pid)) AS n "+listeners); err != nil {
		t.Fatal(err)
	}
	publish(publisher, "meanwhile")
	next("meanwhile")
	listening(1)
	publish(publisher, "after")
	next("after")
	// Closing the database ends the listener.
	two.Close()
	listening(0)
	if err := two.Listen(ctx, "x", func() {}, func(string) {}); !errors.Is(err, db.ErrClosed) {
		t.Error(err)
	}
}
