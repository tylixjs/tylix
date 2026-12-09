package db

import (
	"regexp"
	"strconv"
	"strings"
)

// positional turns ? placeholders into PostgreSQL's $1, $2, ...
// (toPositionalPlaceholders in the ORM), leaving a ? inside quoted text or
// a quoted name alone.
func positional(query string) string {
	var b strings.Builder
	b.Grow(len(query) + 8)
	n := 0
	var quote rune
	for _, c := range query {
		switch {
		case quote != 0:
			if c == quote {
				quote = 0
			}
			b.WriteRune(c)
		case c == '\'' || c == '"':
			quote = c
			b.WriteRune(c)
		case c == '?':
			n++
			b.WriteByte('$')
			b.WriteString(strconv.Itoa(n))
		default:
			b.WriteRune(c)
		}
	}
	return b.String()
}

var insertInto = regexp.MustCompile(`(?i)^\s*INSERT\s+INTO`)
var returning = regexp.MustCompile(`(?i)RETURNING`)

// returningID is ensureReturningId: an INSERT without RETURNING returns its
// id, so PostgreSQL reports the new row's id as SQLite and MySQL do.
func returningID(query string) string {
	if insertInto.MatchString(query) && !returning.MatchString(query) {
		return strings.TrimSuffix(strings.TrimSpace(query), ";") + " RETURNING id"
	}
	return query
}

// isoUTC is /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.
var isoUTC = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$`)

// mysqlDateTime is toMysqlDateTime: an ISO UTC time
// (2026-12-02T09:30:00.123Z) becomes 2026-12-02 09:30:00, which a DATETIME
// column accepts in strict mode. Anything else is left alone.
func mysqlDateTime(value string) string {
	if isoUTC.MatchString(value) {
		return strings.Replace(value[:19], "T", " ", 1)
	}
	return value
}
