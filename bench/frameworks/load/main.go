// A small HTTP/1.1 keep-alive load generator for bench/frameworks: N
// connections, each sending one request at a time (no pipelining) for a
// fixed time, the way a browser reuses a connection. It reads every
// response fully (Content-Length, chunked, or no body for 304/204/HEAD)
// and prints one JSON line:
//
//	{"requests":..,"seconds":..,"rps":..,"bytes":..,"statuses":{"200":..},
//	 "errors":..,"p50":..,"p90":..,"p99":..}   (latencies in ms)
//
// Usage: load -c 50 -d 10 [-H "Name: value"]... [-m GET] http://host:port/path
//
// ab speaks HTTP/1.0, where a 304 without Content-Length ends the
// connection on some servers (Node), and autocannon parses bodies in
// JavaScript and tops out early; this one has neither problem.
package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

type headerList []string

func (h *headerList) String() string     { return strings.Join(*h, ", ") }
func (h *headerList) Set(v string) error { *h = append(*h, v); return nil }

type worker struct {
	requests  int64
	bytes     int64
	errors    int64
	statuses  map[int]int64
	latencies []time.Duration
}

func main() {
	conns := flag.Int("c", 50, "connections")
	seconds := flag.Float64("d", 10, "duration in seconds")
	method := flag.String("m", "GET", "method")
	var headers headerList
	flag.Var(&headers, "H", "request header (repeatable)")
	flag.Parse()
	if flag.NArg() != 1 {
		fmt.Fprintln(os.Stderr, "usage: load [-c n] [-d s] [-H h]... url")
		os.Exit(2)
	}
	target, err := url.Parse(flag.Arg(0))
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(2)
	}
	path := target.RequestURI()
	var req strings.Builder
	fmt.Fprintf(&req, "%s %s HTTP/1.1\r\nHost: %s\r\nUser-Agent: tylix-bench\r\nAccept: */*\r\n", *method, path, target.Host)
	for _, h := range headers {
		req.WriteString(h + "\r\n")
	}
	req.WriteString("\r\n")
	request := []byte(req.String())
	head := *method == "HEAD"

	deadline := time.Now().Add(time.Duration(*seconds * float64(time.Second)))
	workers := make([]*worker, *conns)
	var wg sync.WaitGroup
	started := time.Now()
	for i := range workers {
		w := &worker{statuses: map[int]int64{}, latencies: make([]time.Duration, 0, 1<<16)}
		workers[i] = w
		wg.Add(1)
		go func() {
			defer wg.Done()
			w.run(target.Host, request, head, deadline)
		}()
	}
	wg.Wait()
	elapsed := time.Since(started).Seconds()

	total := &worker{statuses: map[int]int64{}}
	for _, w := range workers {
		total.requests += w.requests
		total.bytes += w.bytes
		total.errors += w.errors
		for s, n := range w.statuses {
			total.statuses[s] += n
		}
		total.latencies = append(total.latencies, w.latencies...)
	}
	sort.Slice(total.latencies, func(a, b int) bool { return total.latencies[a] < total.latencies[b] })
	pct := func(p float64) float64 {
		if len(total.latencies) == 0 {
			return 0
		}
		i := int(p * float64(len(total.latencies)-1))
		return float64(total.latencies[i].Microseconds()) / 1000
	}
	statuses := map[string]int64{}
	for s, n := range total.statuses {
		statuses[strconv.Itoa(s)] = n
	}
	out, _ := json.Marshal(map[string]any{
		"requests": total.requests,
		"seconds":  elapsed,
		"rps":      float64(total.requests) / elapsed,
		"bytes":    total.bytes,
		"statuses": statuses,
		"errors":   total.errors,
		"p50":      pct(0.50),
		"p90":      pct(0.90),
		"p99":      pct(0.99),
	})
	fmt.Println(string(out))
}

func (w *worker) run(host string, request []byte, head bool, deadline time.Time) {
	var conn net.Conn
	var r *bufio.Reader
	for time.Now().Before(deadline) {
		if conn == nil {
			c, err := net.DialTimeout("tcp", host, 5*time.Second)
			if err != nil {
				w.errors++
				time.Sleep(10 * time.Millisecond)
				continue
			}
			conn = c
			r = bufio.NewReaderSize(c, 64*1024)
		}
		conn.SetDeadline(time.Now().Add(30 * time.Second))
		t := time.Now()
		if _, err := conn.Write(request); err != nil {
			w.errors++
			conn.Close()
			conn = nil
			continue
		}
		status, n, keep, err := readResponse(r, head)
		if err != nil {
			w.errors++
			conn.Close()
			conn = nil
			continue
		}
		w.latencies = append(w.latencies, time.Since(t))
		w.requests++
		w.bytes += n
		w.statuses[status]++
		if !keep {
			conn.Close()
			conn = nil
		}
	}
	if conn != nil {
		conn.Close()
	}
}

// readResponse reads one response: its status, the bytes read (head and
// body), and whether the connection can be reused.
func readResponse(r *bufio.Reader, head bool) (status int, n int64, keep bool, err error) {
	line, err := r.ReadSlice('\n')
	if err != nil {
		return 0, 0, false, err
	}
	n += int64(len(line))
	if len(line) < 12 || !strings.HasPrefix(string(line), "HTTP/1.") {
		return 0, n, false, errors.New("bad status line")
	}
	status, err = strconv.Atoi(string(line[9:12]))
	if err != nil {
		return 0, n, false, err
	}
	keep = line[7] == '1'
	length := int64(-1)
	chunked := false
	for {
		line, err := r.ReadSlice('\n')
		if err != nil {
			return status, n, false, err
		}
		n += int64(len(line))
		if len(line) <= 2 {
			break
		}
		colon := strings.IndexByte(string(line), ':')
		if colon < 0 {
			continue
		}
		name := strings.ToLower(string(line[:colon]))
		value := strings.TrimSpace(string(line[colon+1:]))
		switch name {
		case "content-length":
			length, _ = strconv.ParseInt(value, 10, 64)
		case "transfer-encoding":
			chunked = strings.Contains(strings.ToLower(value), "chunked")
		case "connection":
			v := strings.ToLower(value)
			if strings.Contains(v, "close") {
				keep = false
			} else if strings.Contains(v, "keep-alive") {
				keep = true
			}
		}
	}
	if head || status == 304 || status == 204 || status/100 == 1 {
		return status, n, keep, nil
	}
	switch {
	case chunked:
		for {
			line, err := r.ReadSlice('\n')
			if err != nil {
				return status, n, false, err
			}
			n += int64(len(line))
			size, err := strconv.ParseInt(strings.TrimSpace(strings.SplitN(string(line), ";", 2)[0]), 16, 64)
			if err != nil {
				return status, n, false, err
			}
			got, err := r.Discard(int(size) + 2)
			n += int64(got)
			if err != nil {
				return status, n, false, err
			}
			if size == 0 {
				return status, n, keep, nil
			}
		}
	case length >= 0:
		got, err := io.CopyN(io.Discard, r, length)
		n += got
		return status, n, keep, err
	default:
		got, _ := io.Copy(io.Discard, r)
		return status, n + got, false, nil
	}
}
