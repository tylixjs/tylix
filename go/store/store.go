// Package store is the app's store (STORE_DRIVER), as @tylix/core's
// getStore(): a key-value store with expiry and atomic counters, shared by
// every process of the app (except the memory driver). Rate limits and
// the login throttle count in it.
//
//	STORE_DRIVER=database (default)  the app's database: table tylix_store,
//	                                 created on first use with Node's definition
//	STORE_DRIVER=memory              this process only
//
// Keys (STORE_PREFIX, default the app name), values (JSON text) and
// statements are Node's, so a Node and a Go server on one store count the
// same login failures, share one cache and see each other's messages
// (Publish, Subscribe: channel broadcasts travel this way).
//
//	STORE_DRIVER=redis                Redis at REDIS_URL (default
//	                                  redis://127.0.0.1:6379), Node's script and pub/sub
package store

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"go.tylix.dev/clock"
	"go.tylix.dev/db"
	"go.tylix.dev/env"
	"go.tylix.dev/ordered"
)

// Store is the app's store. Safe for concurrent use.
type Store struct {
	driver driver
	prefix string
}

type driver interface {
	get(ctx context.Context, key string) (any, bool, error)
	set(ctx context.Context, key string, value any, ttl time.Duration) error
	delete(ctx context.Context, key string) error
	deletePrefix(ctx context.Context, prefix string) (int64, error)
	increment(ctx context.Context, key string, by int64, ttl time.Duration) (int64, error)
	publish(ctx context.Context, channel string, text []byte) error
	subscribe(ctx context.Context, channel string) (*Subscription, error)
	name() string
}

// DefaultPrefix is the default STORE_PREFIX: the app name, lowercased,
// with runs of other characters turned into "-", then ":".
func DefaultPrefix(appName string) string {
	var b strings.Builder
	dash := false
	for _, c := range strings.ToLower(appName) {
		if c >= 'a' && c <= 'z' || c >= '0' && c <= '9' {
			b.WriteRune(c)
			dash = false
		} else if !dash {
			b.WriteByte('-')
			dash = true
		}
	}
	return b.String() + ":"
}

// FromEnv is the store .env describes: STORE_DRIVER (default database,
// which needs d) and STORE_PREFIX (default from APP_NAME).
func FromEnv(e *env.Env, d *db.DB) (*Store, error) {
	prefix, ok := e.Lookup("STORE_PREFIX")
	if !ok {
		name := strings.TrimSpace(e.Get("APP_NAME"))
		if name == "" {
			name = "Tylix"
		}
		prefix = DefaultPrefix(name)
	}
	driver := strings.ToLower(strings.TrimSpace(e.Get("STORE_DRIVER")))
	switch driver {
	case "", "database":
		if d == nil {
			return nil, errors.New("STORE_DRIVER=database needs the app's database")
		}
		return Database(d, prefix), nil
	case "memory":
		return Memory(prefix), nil
	case "redis":
		url := strings.TrimSpace(e.Get("REDIS_URL"))
		if url == "" {
			url = "redis://127.0.0.1:6379"
		}
		return Redis(url, prefix)
	default:
		return nil, fmt.Errorf("unknown store driver %q: use memory, database or redis", driver)
	}
}

// Memory is a store in this process only.
func Memory(prefix string) *Store {
	return &Store{driver: &memoryStore{values: map[string]memoryValue{}, hub: newHub()}, prefix: prefix}
}

// Database is a store in the app's database (tables created on first
// use).
func Database(d *db.DB, prefix string) *Store {
	s := &databaseStore{db: d, sweepEvery: time.Minute, hub: newHub(), pollEvery: eventPoll, backupPollEvery: backupPoll, retryUnit: time.Second}
	if d.ReadOnly() {
		s.local = &memoryStore{values: map[string]memoryValue{}, hub: newHub()}
	}
	s.lastSweep.Store(time.Now().UnixMilli())
	return &Store{driver: s, prefix: prefix}
}

// Driver is "database", "redis" or "memory".
func (s *Store) Driver() string { return s.driver.name() }

// IsShared is whether other processes share the store (every driver but
// memory).
func (s *Store) IsShared() bool { return s.driver.name() != "memory" }

// Prefix is STORE_PREFIX: what every key starts with.
func (s *Store) Prefix() string { return s.prefix }

// Get is a value (as ordered.Decode reads JSON) and whether it is set.
func (s *Store) Get(ctx context.Context, key string) (any, bool, error) {
	return s.driver.get(ctx, s.prefix+key)
}

// Set stores a value; ttl 0 keeps it until deleted.
func (s *Store) Set(ctx context.Context, key string, value any, ttl time.Duration) error {
	return s.driver.set(ctx, s.prefix+key, value, max(ttl, 0))
}

// Delete removes a key.
func (s *Store) Delete(ctx context.Context, key string) error {
	return s.driver.delete(ctx, s.prefix+key)
}

// DeletePrefix removes every key that starts with prefix and returns how
// many there were.
func (s *Store) DeletePrefix(ctx context.Context, prefix string) (int64, error) {
	return s.driver.deletePrefix(ctx, s.prefix+prefix)
}

// Increment adds by to a counter (created at by, with ttl, when missing or
// expired) and returns the new count.
func (s *Store) Increment(ctx context.Context, key string, by int64, ttl time.Duration) (int64, error) {
	return s.driver.increment(ctx, s.prefix+key, by, max(ttl, 0))
}

// Publish sends message (any JSON value) to every subscriber of channel,
// in every process sharing the store.
func (s *Store) Publish(ctx context.Context, channel string, message any) error {
	text, err := ordered.Marshal(message)
	if err != nil {
		return err
	}
	return s.driver.publish(ctx, s.prefix+channel, text)
}

// Subscribe returns the messages published on channel from now on (by
// any process sharing the store).
func (s *Store) Subscribe(ctx context.Context, channel string) (*Subscription, error) {
	return s.driver.subscribe(ctx, s.prefix+channel)
}

// Sweep deletes every expired value now and returns how many. The
// database driver also does this by itself, at most once a minute after
// writes; memory and Redis expire values on their own (0).
func (s *Store) Sweep(ctx context.Context) (int64, error) {
	d, ok := s.driver.(*databaseStore)
	if !ok || d.local != nil {
		return 0, nil
	}
	if err := d.setup(ctx); err != nil {
		return 0, err
	}
	res, err := d.db.Run(ctx, d.sweepSQL(), clock.Now().UnixMilli())
	return res.Changes, err
}

// Ping returns nil when the store answers.
func (s *Store) Ping(ctx context.Context) error {
	_, _, err := s.Get(ctx, "__ready")
	return err
}

// ---- memory ----

type memoryValue struct {
	value   any
	expires int64 // ms; 0: never
}

type memoryStore struct {
	mu     sync.Mutex
	values map[string]memoryValue
	hub    *hub
}

func (m *memoryStore) name() string { return "memory" }

func expiry(ttl time.Duration) int64 {
	if ttl <= 0 {
		return 0
	}
	return clock.Now().Add(ttl).UnixMilli()
}

func (m *memoryStore) live(key string) (memoryValue, bool) {
	v, ok := m.values[key]
	if ok && v.expires != 0 && v.expires <= clock.Now().UnixMilli() {
		delete(m.values, key)
		return memoryValue{}, false
	}
	return v, ok
}

func (m *memoryStore) get(_ context.Context, key string) (any, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	v, ok := m.live(key)
	if !ok {
		return nil, false, nil
	}
	// Stored as JSON, as the shared drivers do: a caller never shares a
	// value with the store.
	text, err := ordered.Marshal(v.value)
	if err != nil {
		return nil, false, err
	}
	out, err := ordered.Decode(text)
	return out, err == nil, err
}

func (m *memoryStore) set(_ context.Context, key string, value any, ttl time.Duration) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.values[key] = memoryValue{value, expiry(ttl)}
	return nil
}

func (m *memoryStore) delete(_ context.Context, key string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.values, key)
	return nil
}

func (m *memoryStore) deletePrefix(_ context.Context, prefix string) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var n int64
	for k := range m.values {
		if strings.HasPrefix(k, prefix) {
			delete(m.values, k)
			n++
		}
	}
	return n, nil
}

func (m *memoryStore) increment(_ context.Context, key string, by int64, ttl time.Duration) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	v, ok := m.live(key)
	if !ok {
		m.values[key] = memoryValue{by, expiry(ttl)}
		return by, nil
	}
	n, _ := db.Int64(v.value)
	v.value = n + by
	m.values[key] = v
	return n + by, nil
}

// ---- database ----

// databaseStore is STORE_DRIVER=database (createDatabaseStore): values in
// tylix_store, the same table, index, statements and value encoding (JSON
// text) as Node. Expired values are swept at most once a minute, after a
// write.
//
// On a read-only database (TYLIX_DB_READ_ONLY=1) nothing is written to the
// tables: writes, counters and messages stay in this process's memory, and
// get looks there first, then in the table (as in Node).
type databaseStore struct {
	db         *db.DB
	mu         sync.Mutex
	ready      bool
	lastSweep  atomic.Int64
	sweepEvery time.Duration
	local      *memoryStore // set when the database is read-only

	hub       *hub
	published atomic.Int64
	pollerMu  sync.Mutex
	polling   bool
	// How often the messages are read: normally, and while PostgreSQL's
	// notifications arrive. Tests change them.
	pollEvery, backupPollEvery, retryUnit time.Duration
}

func (s *databaseStore) name() string { return "database" }

// Several processes start at once and race to create the same table or
// index; the loser gets "already exists". The object is there, which is
// all that's needed.
func alreadyExists(err error) bool {
	var e *db.Error
	if !errors.As(err, &e) {
		return false
	}
	m := strings.ToLower(e.Message)
	return strings.Contains(m, "already exists") || strings.Contains(m, "duplicate key name") || db.IsUniqueViolation(err)
}

func (s *databaseStore) q(name string) string { return s.db.Quote(name) }

func (s *databaseStore) setup(ctx context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ready {
		return nil
	}
	// Node's definitions on each database.
	dialect := s.db.Dialect()
	bigint, key, text, increments := "BIGINT", "TEXT", "TEXT", "SERIAL PRIMARY KEY"
	switch {
	case dialect == db.SQLite:
		bigint, increments = "INTEGER", "INTEGER PRIMARY KEY AUTOINCREMENT"
	case dialect.IsMySQL():
		key, text, increments = "VARCHAR(255)", "MEDIUMTEXT", "INT AUTO_INCREMENT PRIMARY KEY"
	}
	statements := []string{
		fmt.Sprintf("CREATE TABLE IF NOT EXISTS %s (%s %s PRIMARY KEY, %s %s, %s %s)", s.q("tylix_store"), s.q("key"), key, s.q("value"), text, s.q("expires_at"), bigint),
		fmt.Sprintf("CREATE TABLE IF NOT EXISTS %s (%s %s, %s %s, %s %s, %s %s)", s.q("tylix_events"), s.q("id"), increments, s.q("channel"), key, s.q("message"), text, s.q("created_at"), bigint),
	}
	for _, sql := range statements {
		if _, err := s.db.Run(ctx, sql); err != nil && !alreadyExists(err) {
			return err
		}
	}
	for _, index := range [][3]string{{"tylix_store", "tylix_store_expires_at", "expires_at"}, {"tylix_events", "tylix_events_created_at", "created_at"}} {
		if err := s.ensureIndex(ctx, index[0], index[1], index[2]); err != nil {
			return err
		}
	}
	s.ready = true
	return nil
}

func (s *databaseStore) ensureIndex(ctx context.Context, table, name, column string) error {
	create := "CREATE INDEX IF NOT EXISTS "
	if s.db.Dialect().IsMySQL() {
		// MySQL has no CREATE INDEX IF NOT EXISTS (MariaDB does).
		row, err := s.db.Get(ctx, "SELECT COUNT(*) AS n FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ? AND index_name = ?", table, name)
		if err != nil {
			return err
		}
		if n, _ := row.Get("n"); n != nil {
			if c, _ := db.Int64(n); c > 0 {
				return nil
			}
		}
		create = "CREATE INDEX "
	}
	if _, err := s.db.Run(ctx, fmt.Sprintf("%s%s ON %s (%s)", create, s.q(name), s.q(table), s.q(column))); err != nil && !alreadyExists(err) {
		return err
	}
	return nil
}

func (s *databaseStore) sweepSQL() string {
	return fmt.Sprintf("DELETE FROM %s WHERE %s IS NOT NULL AND %s <= ?", s.q("tylix_store"), s.q("expires_at"), s.q("expires_at"))
}

// maybeSweep deletes expired values in the background when the last sweep
// is old enough. Without it, keys nobody reads again (a rate limit's
// window for one IP) would stay forever.
func (s *databaseStore) maybeSweep() {
	now := time.Now().UnixMilli()
	last := s.lastSweep.Load()
	if now-last < s.sweepEvery.Milliseconds() || !s.lastSweep.CompareAndSwap(last, now) {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_, _ = s.db.Run(ctx, s.sweepSQL(), clock.Now().UnixMilli()) // the next sweep catches up
	}()
}

func (s *databaseStore) get(ctx context.Context, key string) (any, bool, error) {
	if s.local != nil {
		if v, ok, err := s.local.get(ctx, key); ok || err != nil {
			return v, ok, err
		}
	} else if err := s.setup(ctx); err != nil {
		return nil, false, err
	}
	row, err := s.db.Get(ctx, fmt.Sprintf("SELECT %s, %s FROM %s WHERE %s = ?", s.q("value"), s.q("expires_at"), s.q("tylix_store"), s.q("key")), key)
	if s.local != nil && db.IsMissingTable(err) {
		return nil, false, nil // never stored, and a read-only app can't make the table
	}
	if err != nil || row == nil {
		return nil, false, err
	}
	exp, _ := row.Get("expires_at")
	if n, ok := db.Int64(exp); ok && exp != nil && n <= clock.Now().UnixMilli() {
		if s.local != nil {
			return nil, false, nil
		}
		return nil, false, s.delete(ctx, key)
	}
	text, _ := row.String("value")
	v, err := ordered.Decode([]byte(text))
	if err != nil {
		return nil, false, nil
	}
	return v, true, nil
}

func (s *databaseStore) set(ctx context.Context, key string, value any, ttl time.Duration) error {
	if s.local != nil {
		return s.local.set(ctx, key, value, ttl)
	}
	if err := s.setup(ctx); err != nil {
		return err
	}
	text, err := ordered.MarshalString(value)
	if err != nil {
		return err
	}
	var expires any
	if ttl > 0 {
		expires = clock.Now().Add(ttl).UnixMilli()
	}
	k, v, e := s.q("key"), s.q("value"), s.q("expires_at")
	if s.db.Dialect().IsMySQL() {
		_, err = s.db.Run(ctx, fmt.Sprintf("INSERT INTO %s (%s, %s, %s) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE %s = VALUES(%s), %s = VALUES(%s)",
			s.q("tylix_store"), k, v, e, v, v, e, e), key, text, expires)
	} else {
		_, err = s.db.Get(ctx, fmt.Sprintf("INSERT INTO %s (%s, %s, %s) VALUES (?, ?, ?) ON CONFLICT (%s) DO UPDATE SET %s = excluded.%s, %s = excluded.%s RETURNING %s",
			s.q("tylix_store"), k, v, e, k, v, v, e, e, k), key, text, expires)
	}
	if err == nil {
		s.maybeSweep()
	}
	return err
}

func (s *databaseStore) delete(ctx context.Context, key string) error {
	if s.local != nil {
		return s.local.delete(ctx, key)
	}
	if err := s.setup(ctx); err != nil {
		return err
	}
	_, err := s.db.Run(ctx, fmt.Sprintf("DELETE FROM %s WHERE %s = ?", s.q("tylix_store"), s.q("key")), key)
	return err
}

func (s *databaseStore) deletePrefix(ctx context.Context, prefix string) (int64, error) {
	if s.local != nil {
		return s.local.deletePrefix(ctx, prefix)
	}
	if err := s.setup(ctx); err != nil {
		return 0, err
	}
	// "!" escapes LIKE wildcards: a backslash would itself need escaping
	// on MySQL.
	var b strings.Builder
	for _, c := range prefix {
		if c == '!' || c == '%' || c == '_' {
			b.WriteByte('!')
		}
		b.WriteRune(c)
	}
	b.WriteByte('%')
	res, err := s.db.Run(ctx, fmt.Sprintf("DELETE FROM %s WHERE %s LIKE ? ESCAPE '!'", s.q("tylix_store"), s.q("key")), b.String())
	return res.Changes, err
}

func (s *databaseStore) increment(ctx context.Context, key string, by int64, ttl time.Duration) (int64, error) {
	if s.local != nil {
		return s.local.increment(ctx, key, by, ttl)
	}
	if err := s.setup(ctx); err != nil {
		return 0, err
	}
	s.maybeSweep()
	now := clock.Now().UnixMilli()
	var fresh any
	if ttl > 0 {
		fresh = now + ttl.Milliseconds()
	}
	t, k, v, e := s.q("tylix_store"), s.q("key"), s.q("value"), s.q("expires_at")
	if s.db.Dialect().IsMySQL() {
		// MySQL: the stored count is exact; the returned one can be off
		// by concurrent increments (as in Node).
		by64 := fmt.Sprint(by)
		_, err := s.db.Run(ctx, fmt.Sprintf(
			"INSERT INTO %s (%s, %s, %s) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE %s = IF(%s IS NOT NULL AND %s <= ?, ?, CAST(%s AS SIGNED) + ?), %s = IF(%s IS NOT NULL AND %s <= ?, ?, %s)",
			t, k, v, e, v, e, e, v, e, e, e, e),
			key, by64, fresh, now, by64, by, now, fresh)
		if err != nil {
			return by, err
		}
		row, err := s.db.Get(ctx, fmt.Sprintf("SELECT %s FROM %s WHERE %s = ?", v, t, k), key)
		if err != nil || row == nil {
			return by, err
		}
		value, _ := row.Get("value")
		if n, ok := db.Int64(value); ok {
			return n, nil
		}
		return by, nil
	}
	expired := fmt.Sprintf("%s.%s IS NOT NULL AND %s.%s <= ?", t, e, t, e)
	by64 := fmt.Sprint(by)
	row, err := s.db.Get(ctx, fmt.Sprintf(
		"INSERT INTO %s (%s, %s, %s) VALUES (?, ?, ?) ON CONFLICT (%s) DO UPDATE SET %s = CASE WHEN %s THEN ? ELSE CAST(CAST(%s.%s AS INTEGER) + CAST(? AS INTEGER) AS TEXT) END, %s = CASE WHEN %s THEN ? ELSE %s.%s END RETURNING %s",
		t, k, v, e, k, v, expired, t, v, e, expired, t, e, v),
		key, by64, fresh, now, by64, by, now, fresh)
	if err != nil || row == nil {
		return by, err
	}
	value, _ := row.Get("value")
	if n, ok := db.Int64(value); ok {
		return n, nil
	}
	return by, nil
}
