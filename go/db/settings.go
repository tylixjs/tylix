package db

import (
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"go.tylix.dev/env"
)

// Settings say where the app's database is, as loadConfig (@tylix/shared)
// reads them from .env.
type Settings struct {
	Dialect Dialect
	// Filename is the SQLite file (or ":memory:").
	Filename string
	// URL is DATABASE_URL (PostgreSQL and CockroachDB), which wins over
	// Host, Port, User, Password and Name.
	URL      string
	Host     string
	Port     int
	User     string
	Password string
	Name     string
	// SSL is DATABASE_SSL: nil leaves it to the URL (off without one),
	// true is TLS with the certificate checked, false is no TLS.
	SSL *bool
	// SSLCA is DATABASE_SSL_CA (MySQL and MariaDB): the file of the CA
	// certificate to trust. It turns TLS on unless SSL is false.
	SSLCA string
	// PoolMax is DATABASE_POOL_MAX (default 10; 8 for SQLite files).
	PoolMax int
	// NoPrepare is DATABASE_PREPARE=false: PostgreSQL, MySQL and MariaDB
	// plan each statement again every time it runs. For poolers that don't
	// support prepared statements.
	NoPrepare bool
	// QueryTimeout is DATABASE_QUERY_TIMEOUT_MS (default 0, no limit): the
	// database stops a statement that runs longer. On MySQL only SELECTs
	// have one; SQLite has none.
	QueryTimeout time.Duration
	// Replicas are DATABASE_REPLICA_HOSTS (comma separated): the hosts (or
	// host:port) of read replicas, for DB.Replica. The other settings are
	// the database's.
	Replicas []string
	// isReplica is one of them: a connection that takes long is given up.
	isReplica bool
	// ReadOnly is TYLIX_DB_READ_ONLY=1 (tylix tinker --read-only): the
	// database refuses every write on this app's connections. SQLite files
	// are opened read-only; the others get a read-only session.
	ReadOnly bool
}

// SettingsFromEnv reads DATABASE_DRIVER (default sqlite; "none" counts as
// unset) and its settings. Missing values take loadConfig's defaults: host
// 127.0.0.1, the driver's port, user root (MySQL, MariaDB, CockroachDB) or
// postgres, and the app folder's name as the database name.
func SettingsFromEnv(e *env.Env, baseDir string) (Settings, error) {
	get := func(key string) string { return strings.TrimSpace(e.Get(key)) }
	driver := strings.ToLower(get("DATABASE_DRIVER"))
	if driver == "" || driver == "none" {
		driver = "sqlite"
	}
	var s Settings
	switch driver {
	case "sqlite":
		s.Dialect = SQLite
	case "mysql":
		s.Dialect = MySQL
	case "mariadb":
		s.Dialect = MariaDB
	case "postgres", "postgresql":
		s.Dialect = Postgres
	case "cockroach", "cockroachdb":
		s.Dialect = Cockroach
	case "mongodb":
		return s, newError("DATABASE_DRIVER=mongodb isn't supported by the Go backend (rfcs/0002-go-and-java-backends.md). Use SQLite, MySQL, MariaDB, PostgreSQL or CockroachDB.")
	default:
		return s, newError("Unknown DATABASE_DRIVER %q. Use sqlite, mysql, mariadb, postgres or cockroach.", driver)
	}
	if n := get("DATABASE_POOL_MAX"); n != "" {
		v, err := strconv.Atoi(n)
		if err != nil || v <= 0 {
			return s, newError("DATABASE_POOL_MAX must be a whole number above 0, got %q.", n)
		}
		s.PoolMax = v
	}
	switch strings.ToLower(get("DATABASE_PREPARE")) {
	case "false", "0":
		s.NoPrepare = true
	}
	if n := get("DATABASE_QUERY_TIMEOUT_MS"); n != "" {
		v, err := strconv.Atoi(n)
		if err != nil || v < 0 {
			return s, newError("DATABASE_QUERY_TIMEOUT_MS must be a whole number, 0 or more, got %q.", n)
		}
		s.QueryTimeout = time.Duration(v) * time.Millisecond
	}
	for host := range strings.SplitSeq(get("DATABASE_REPLICA_HOSTS"), ",") {
		if host = strings.TrimSpace(host); host != "" {
			s.Replicas = append(s.Replicas, host)
		}
	}
	switch strings.ToLower(get("TYLIX_DB_READ_ONLY")) {
	case "true", "1":
		s.ReadOnly = true
	}

	if s.Dialect == SQLite {
		s.Filename = e.Get("DATABASE_FILENAME")
		if s.Filename == "" {
			s.Filename = "database.sqlite"
		}
		if s.Filename != ":memory:" && !filepath.IsAbs(s.Filename) {
			s.Filename = filepath.Join(baseDir, s.Filename)
		}
		return s, nil
	}

	defaultPort, defaultUser := 3306, "root"
	switch s.Dialect {
	case Postgres:
		defaultPort, defaultUser = 5432, "postgres"
	case Cockroach:
		defaultPort = 26257
	}
	s.Host = get("DATABASE_HOST")
	if s.Host == "" {
		s.Host = "127.0.0.1"
	}
	s.Port = defaultPort
	if p := get("DATABASE_PORT"); p != "" {
		v, err := strconv.Atoi(p)
		if err != nil || v <= 0 || v > 65535 {
			return s, newError("DATABASE_PORT must be a port number, got %q.", p)
		}
		s.Port = v
	}
	s.User = get("DATABASE_USER")
	if s.User == "" {
		s.User = defaultUser
	}
	s.Password = e.Get("DATABASE_PASSWORD")
	s.Name = get("DATABASE_NAME")
	if s.Name == "" {
		s.Name = folderName(baseDir)
	}
	if s.Dialect.IsPostgres() {
		s.URL = get("DATABASE_URL")
	} else if ca := get("DATABASE_SSL_CA"); ca != "" {
		if !filepath.IsAbs(ca) {
			ca = filepath.Join(baseDir, ca)
		}
		s.SSLCA = ca
	}
	switch strings.ToLower(get("DATABASE_SSL")) {
	case "true", "1":
		on := true
		s.SSL = &on
	case "false", "0":
		off := false
		s.SSL = &off
	}
	return s, nil
}

// The app folder's name: loadConfig's default database name.
func folderName(baseDir string) string {
	abs, err := filepath.Abs(baseDir)
	if err == nil {
		if real, err := filepath.EvalSymlinks(abs); err == nil {
			abs = real
		}
		if name := filepath.Base(abs); name != "" && name != "." && name != string(filepath.Separator) {
			return name
		}
	}
	return "tylix"
}

// FromEnv opens the database .env describes (SettingsFromEnv).
// Connections open on first use.
func FromEnv(e *env.Env, baseDir string) (*DB, error) {
	s, err := SettingsFromEnv(e, baseDir)
	if err != nil {
		return nil, err
	}
	return Open(s)
}

// Open opens a database. Connections open on first use.
func Open(s Settings) (*DB, error) {
	d, err := openOne(s)
	if err != nil || len(s.Replicas) == 0 || s.Dialect == SQLite {
		return d, err
	}
	replicas, err := s.replicaSettings()
	if err != nil {
		return nil, err
	}
	var opened []*DB
	for _, r := range replicas {
		one, err := openOne(r)
		if err != nil {
			return nil, err
		}
		opened = append(opened, one)
	}
	d.addReplicas(opened)
	return d, nil
}

func openOne(s Settings) (*DB, error) {
	switch {
	case s.Dialect == SQLite:
		if s.Filename != ":memory:" {
			if dir := filepath.Dir(s.Filename); dir != "" {
				if _, err := os.Stat(dir); err != nil {
					return nil, newError("the folder of DATABASE_FILENAME (%s) doesn't exist", dir)
				}
			}
		}
		size := 8
		if s.PoolMax > 0 {
			size = s.PoolMax
		}
		return openSQLite(s.Filename, size, s.ReadOnly)
	case s.Dialect.IsMySQL():
		return openMySQL(s)
	default:
		return openPostgres(s)
	}
}

// OpenURL opens a database from a URL, as the drivers' tests and tools
// name them: sqlite::memory:, sqlite:path/to/file.sqlite,
// mysql://user:pass@host:port/name, mariadb://..., postgres://...,
// cockroach://... (cockroach URLs are PostgreSQL URLs).
func OpenURL(raw string) (*DB, error) {
	if rest, ok := strings.CutPrefix(raw, "sqlite:"); ok {
		rest = strings.TrimPrefix(rest, "//")
		return Open(Settings{Dialect: SQLite, Filename: rest})
	}
	u, err := url.Parse(raw)
	if err != nil {
		return nil, newError("%s isn't a database URL: %v", raw, err)
	}
	s := Settings{Host: u.Hostname(), User: u.User.Username(), Name: strings.TrimPrefix(u.Path, "/")}
	s.Password, _ = u.User.Password()
	switch u.Scheme {
	case "mysql":
		s.Dialect, s.Port = MySQL, 3306
	case "mariadb":
		s.Dialect, s.Port = MariaDB, 3306
	case "postgres", "postgresql":
		s.Dialect, s.Port = Postgres, 5432
	case "cockroach", "cockroachdb":
		s.Dialect, s.Port = Cockroach, 26257
	default:
		return nil, newError("%s: unknown database scheme %q", raw, u.Scheme)
	}
	if p := u.Port(); p != "" {
		s.Port, err = strconv.Atoi(p)
		if err != nil {
			return nil, newError("%s: bad port", raw)
		}
	}
	return Open(s)
}
