package db

import (
	"container/list"
	"strings"
	"sync"
	"sync/atomic"
)

// Prepared statements: the database parses and plans a statement once for
// a connection instead of each time it runs, which for a small join is
// most of its cost.
//
// A statement is prepared the second time it is seen, so those that run
// once (a WHERE IN of an unusual length) don't cost an extra round trip.
// DATABASE_PREPARE=false turns this off.

const (
	// maxStatements are remembered per PostgreSQL connection, and per pool
	// on MySQL and MariaDB.
	maxStatements = 128
	// maxStatementBytes: longer ones (bulk inserts) are rarely repeated.
	maxStatementBytes = 8 << 10
)

// preparable says whether query is worth preparing.
func preparable(query string) bool {
	if len(query) > maxStatementBytes {
		return false
	}
	query = strings.TrimLeft(query, " \t\r\n(")
	for _, verb := range []string{"SELECT", "INSERT", "UPDATE", "DELETE", "WITH"} {
		if len(query) > len(verb) && strings.EqualFold(query[:len(verb)], verb) {
			return true
		}
	}
	return false
}

// lru remembers the statements used last. S is what a prepared one is;
// one seen only once has none yet.
type lru[S any] struct {
	size  int
	order *list.List // *lruEntry[S], the newest first
	items map[string]*list.Element
}

type lruEntry[S any] struct {
	query    string
	stmt     S
	prepared bool
}

func newLRU[S any](size int) *lru[S] {
	return &lru[S]{size: size, order: list.New(), items: map[string]*list.Element{}}
}

// use marks query as used now. seen is whether it was used before; out is
// the entry that had to go to make room, if any.
func (l *lru[S]) use(query string) (entry *lruEntry[S], seen bool, out *lruEntry[S]) {
	if e, ok := l.items[query]; ok {
		l.order.MoveToFront(e)
		return e.Value.(*lruEntry[S]), true, nil
	}
	entry = &lruEntry[S]{query: query}
	l.items[query] = l.order.PushFront(entry)
	if l.order.Len() > l.size {
		out = l.order.Remove(l.order.Back()).(*lruEntry[S])
		delete(l.items, out.query)
	}
	return entry, false, out
}

func (l *lru[S]) remove(query string) {
	if e, ok := l.items[query]; ok {
		l.order.Remove(e)
		delete(l.items, query)
	}
}

// preparing is a pool's switch: DATABASE_PREPARE, and off for good once
// the database turns out not to keep statements (a pooler in between).
type preparing struct {
	off  atomic.Bool
	once sync.Once
}
