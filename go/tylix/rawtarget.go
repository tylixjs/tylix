package tylix

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"net"
	"net/http"
	"strconv"
	"strings"
)

// Go's HTTP server refuses a request whose target has a bad % escape
// ("/posts/%E0%A4%A") with its own "400 Bad Request", before any handler
// runs. Node accepts it and answers with its error pages, so the Go server
// must see it too. rawTargetListener wraps each connection: where a
// request line's target has a % not followed by two hex digits, it writes
// that % as %25 and passes the target as sent in a header whose name ends
// in a secret chosen at startup, so a client can't forge it. Every other
// request goes through untouched.
//
// To find where each request starts it follows HTTP/1.1 framing: the
// head, then Content-Length bytes or a chunked body. Anything it doesn't
// understand (an upgrade, a malformed head) switches it to passing bytes
// through as they are for the rest of the connection, which is what Go
// would see without it.

const maxHeadBytes = 1<<20 + 4096

func newTargetHeader() string {
	var b [12]byte
	_, _ = rand.Read(b[:])
	return "X-Tylix-Target-" + hex.EncodeToString(b[:])
}

type rawTargetListener struct {
	net.Listener
	header string
	// mapV4: the socket is IPv6 and also takes IPv4 (no HOST, or HOST=::).
	// Node then reports an IPv4 client as "::ffff:127.0.0.1", where Go
	// reports "127.0.0.1". The client IP is part of the login throttle keys
	// and of the device list, so Go reports it as Node does.
	mapV4 bool
}

func (l *rawTargetListener) Accept() (net.Conn, error) {
	c, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	conn := &rawTargetConn{Conn: c, header: l.header}
	if a, ok := c.RemoteAddr().(*net.TCPAddr); ok && l.mapV4 && a.IP.To4() != nil {
		conn.remote = mappedV4Addr{a}
	}
	return conn, nil
}

// mappedV4Addr is an IPv4 client of a dual-stack socket, written as Node
// writes it: "[::ffff:127.0.0.1]:51234".
type mappedV4Addr struct{ *net.TCPAddr }

func (a mappedV4Addr) String() string {
	return net.JoinHostPort("::ffff:"+a.IP.To4().String(), strconv.Itoa(a.Port))
}

func (c *rawTargetConn) RemoteAddr() net.Addr {
	if c.remote != nil {
		return c.remote
	}
	return c.Conn.RemoteAddr()
}

type framing int

const (
	inHead framing = iota
	inBody
	inChunkSize
	inChunkData
	inChunkEnd
	inTrailer
	passThrough
)

type rawTargetConn struct {
	net.Conn
	remote  net.Addr // when set, replaces Conn.RemoteAddr
	header  string
	state   framing
	head    []byte // the head (or chunk line) read so far
	remain  int64  // body or chunk bytes still to come
	pending []byte // processed bytes not yet returned
	buf     [32 << 10]byte
}

// CloseWrite lets the server send its FIN before closing (net/http waits a
// moment after it, so a client still sending a body reads the response
// instead of a reset).
func (c *rawTargetConn) CloseWrite() error {
	if cw, ok := c.Conn.(interface{ CloseWrite() error }); ok {
		return cw.CloseWrite()
	}
	return nil
}

func (c *rawTargetConn) Read(p []byte) (int, error) {
	for len(c.pending) == 0 {
		n, err := c.Conn.Read(c.buf[:])
		if n > 0 {
			c.pending = c.process(c.buf[:n])
		}
		if err != nil {
			if len(c.pending) == 0 {
				if len(c.head) > 0 && c.state != passThrough { // a head cut off: let Go see it
					c.pending, c.head = c.head, nil
					break
				}
				return 0, err
			}
			break
		}
	}
	n := copy(p, c.pending)
	c.pending = c.pending[n:]
	return n, nil
}

// process runs bytes through the framing and returns what to pass on.
func (c *rawTargetConn) process(in []byte) []byte {
	var out []byte
	for len(in) > 0 {
		switch c.state {
		case passThrough:
			return append(out, in...)
		case inBody, inChunkData:
			n := int64(len(in))
			if n > c.remain {
				n = c.remain
			}
			out = append(out, in[:n]...)
			in = in[n:]
			c.remain -= n
			if c.remain == 0 {
				if c.state == inBody {
					c.state = inHead
				} else {
					c.state = inChunkEnd
				}
			}
		case inHead:
			c.head = append(c.head, in...)
			in = nil
			end := headEnd(c.head)
			if end < 0 {
				if len(c.head) > maxHeadBytes {
					c.state = passThrough
					out = append(out, c.head...)
					c.head = nil
				}
				continue
			}
			head, rest := c.head[:end], c.head[end:]
			c.head = nil
			out = append(out, c.rewrite(head)...)
			in = rest
		default: // a line of the chunked framing
			at := bytes.IndexByte(in, '\n')
			if at < 0 {
				c.head = append(c.head, in...)
				out = append(out, in...)
				in = nil
				if len(c.head) > 4096 {
					c.state = passThrough
				}
				continue
			}
			line := append(c.head, in[:at+1]...)
			c.head = nil
			out = append(out, in[:at+1]...)
			in = in[at+1:]
			c.endLine(bytes.TrimRight(line, "\r\n"))
		}
	}
	return out
}

// endLine moves the chunked framing on after a full line.
func (c *rawTargetConn) endLine(line []byte) {
	switch c.state {
	case inChunkSize:
		size, _, _ := bytes.Cut(line, []byte(";"))
		n, err := strconv.ParseInt(strings.TrimSpace(string(size)), 16, 64)
		switch {
		case err != nil || n < 0:
			c.state = passThrough
		case n == 0:
			c.state = inTrailer
		default:
			c.state, c.remain = inChunkData, n
		}
	case inChunkEnd:
		if len(line) != 0 {
			c.state = passThrough
		} else {
			c.state = inChunkSize
		}
	case inTrailer:
		if len(line) == 0 {
			c.state = inHead
		}
	}
}

// headEnd is the length of a complete head (through its blank line), or
// -1.
func headEnd(b []byte) int {
	// Blank lines before the request line are skipped, as Go does.
	start := 0
	for start < len(b) && (b[start] == '\r' || b[start] == '\n') {
		start++
	}
	for i := start; i < len(b); i++ {
		if b[i] != '\n' {
			continue
		}
		if i+1 < len(b) && b[i+1] == '\n' {
			return i + 2
		}
		if i+2 < len(b) && b[i+1] == '\r' && b[i+2] == '\n' {
			return i + 3
		}
	}
	return -1
}

// rewrite fixes the request line of a head if it needs it, and sets the
// framing of what follows the head.
func (c *rawTargetConn) rewrite(head []byte) []byte {
	lines := strings.Split(strings.TrimLeft(string(head), "\r\n"), "\n")
	requestLine := strings.TrimSuffix(lines[0], "\r")
	parts := strings.Split(requestLine, " ")
	c.state = inHead
	chunked, length, upgrade := false, int64(0), false
	for _, l := range lines[1:] {
		name, value, ok := strings.Cut(strings.TrimSuffix(l, "\r"), ":")
		if !ok {
			continue
		}
		value = strings.TrimSpace(value)
		switch strings.ToLower(strings.TrimSpace(name)) {
		case "transfer-encoding":
			codings := strings.Split(strings.ToLower(value), ",")
			chunked = strings.TrimSpace(codings[len(codings)-1]) == "chunked"
		case "content-length":
			n, err := strconv.ParseInt(value, 10, 64)
			if err != nil || n < 0 {
				c.state = passThrough // Go answers 400 and closes
				return head
			}
			length = n
		case "upgrade":
			upgrade = true
		}
	}
	switch {
	case len(parts) != 3 || upgrade || parts[0] == http.MethodConnect:
		c.state = passThrough
	case chunked:
		c.state = inChunkSize
	case length > 0:
		c.state, c.remain = inBody, length
	}
	if len(parts) != 3 || !badEscape(parts[1]) {
		return head
	}
	var b strings.Builder
	b.WriteString(parts[0] + " " + fixEscapes(parts[1]) + " " + parts[2] + "\r\n")
	b.WriteString(c.header + ": " + parts[1] + "\r\n")
	b.WriteString(strings.Join(lines[1:], "\n")) // the rest of the head as sent
	return []byte(b.String())
}

func isHex(c byte) bool {
	return c >= '0' && c <= '9' || c >= 'a' && c <= 'f' || c >= 'A' && c <= 'F'
}

func badEscape(target string) bool {
	for i := 0; i < len(target); i++ {
		if target[i] == '%' && (i+2 >= len(target) || !isHex(target[i+1]) || !isHex(target[i+2])) {
			return true
		}
	}
	return false
}

func fixEscapes(target string) string {
	var b strings.Builder
	for i := 0; i < len(target); i++ {
		if target[i] == '%' && (i+2 >= len(target) || !isHex(target[i+1]) || !isHex(target[i+2])) {
			b.WriteString("%25")
		} else {
			b.WriteByte(target[i])
		}
	}
	return b.String()
}

// rawTarget is the request target as the client sent it.
func (s *server) rawTarget(r *http.Request) string {
	if s.targetHeader != "" {
		if t := r.Header.Get(s.targetHeader); t != "" {
			r.Header.Del(s.targetHeader)
			return t
		}
	}
	if strings.HasPrefix(r.RequestURI, "/") {
		return r.RequestURI
	}
	// An absolute-form target ("GET http://host/path"): its path.
	target := r.URL.EscapedPath()
	if r.URL.RawQuery != "" || r.URL.ForceQuery {
		target += "?" + r.URL.RawQuery
	}
	return target
}
