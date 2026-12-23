package tylix

import (
	"context"
	"net/http"
	"net/netip"
	"os"
	"runtime"
	"strconv"
	"strings"
	"time"

	"go.tylix.dev/auth"
	"go.tylix.dev/db"
	"go.tylix.dev/metrics"
	"go.tylix.dev/ordered"
)

// serverMetrics is what METRICS=true records, under the names the Node
// server uses, in metrics.Default with the app's own.
type serverMetrics struct {
	requests *metrics.Counter
	duration *metrics.Histogram
}

// queryBuckets are the upper bounds of a statement's duration, in seconds.
var queryBuckets = []float64{0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 5}

func newServerMetrics(s *server) *serverMetrics {
	metrics.Default.GaugeFunc("process_resident_memory_bytes", "Resident memory", nil, func(set func(float64, ...string)) {
		set(float64(residentMemory()))
	})
	metrics.Default.GaugeFunc("process_uptime_seconds", "Seconds since the process started", nil, func(set func(float64, ...string)) {
		set(float64(int64(time.Since(s.started).Seconds())))
	})
	metrics.Default.GaugeFunc("go_goroutines", "Goroutines running", nil, func(set func(float64, ...string)) {
		set(float64(runtime.NumGoroutine()))
	})
	metrics.Default.GaugeFunc("http_requests_in_flight", "Requests being answered", nil, func(set func(float64, ...string)) {
		set(float64(s.load.inFlight.Load()))
	})
	metrics.Default.GaugeFunc("http_requests_shed", "Requests answered 503 because the server was overloaded", nil, func(set func(float64, ...string)) {
		set(float64(s.load.shed.Load()))
	})
	if s.services != nil {
		database := s.services.db
		took := metrics.NewHistogram("db_query_duration_seconds", "Database statement duration by driver", queryBuckets, "driver")
		database.OnQuery(func(q db.QueryEvent) { took.Observe(q.Duration.Seconds(), q.Driver) })
		metrics.Default.GaugeFunc("db_pool_connections", "Open database connections by state", []string{"state"}, func(set func(float64, ...string)) {
			pool := database.Pool()
			set(float64(pool.InUse), "used")
			set(float64(pool.Idle), "idle")
		})
		metrics.Default.GaugeFunc("db_pool_max", "The most database connections the pool opens", nil, func(set func(float64, ...string)) {
			set(float64(database.Pool().Max))
		})
	}
	return &serverMetrics{
		requests: metrics.NewCounter("http_requests_total", "HTTP requests by method, route and status", "method", "route", "status"),
		duration: metrics.NewHistogram("http_request_duration_seconds", "HTTP request duration by method and route", metrics.DefaultBuckets, "method", "route"),
	}
}

// record counts an answered request. m is nil without METRICS=true.
func (m *serverMetrics) record(info *RequestInfo, status int, elapsed time.Duration) {
	if m == nil {
		return
	}
	// The route's pattern, not the URL: /posts/:id stays one series. The
	// same for a method nobody defined: a client can send any word.
	route, method := info.route, "other"
	if route == "" {
		route = "other"
		if status == http.StatusNotFound {
			route = "not_found"
		}
	}
	switch info.Method {
	case http.MethodGet, http.MethodHead, http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete, http.MethodOptions:
		method = info.Method
	}
	m.requests.Inc(method, route, strconv.Itoa(status))
	m.duration.Observe(elapsed.Seconds(), method, route)
}

// metrics is /metrics (METRICS=true): Prometheus text, for loopback
// clients or with METRICS_TOKEN as a bearer token, as Node answers it.
func (s *server) metrics(info *RequestInfo, r *http.Request) *response {
	var allowed bool
	if s.config.MetricsToken != "" {
		allowed = auth.TimingSafeEqual(r.Header.Get("Authorization"), "Bearer "+s.config.MetricsToken)
	} else if ip, err := netip.ParseAddr(info.IP); err == nil {
		allowed = ip.Unmap().IsLoopback()
	}
	if !allowed {
		msg := "Set METRICS_TOKEN to read metrics from another machine."
		if s.config.MetricsToken != "" {
			msg = "Send the METRICS_TOKEN as a bearer token."
		}
		return jsonResponse(403, ordered.New("error", msg))
	}
	if s.services != nil {
		ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
		defer cancel()
		// Without a jobs table there is nothing to report.
		if n, err := s.services.db.Table("jobs").Where("status", "pending").Count(ctx); err == nil {
			metrics.NewGauge("tylix_jobs_pending", "Queued jobs waiting for a worker").Set(float64(n))
		}
	}
	body := metrics.Default.Render()
	if s.renderer != nil {
		body += s.renderer.metrics()
	}
	res := htmlResponse(200, "text/plain; version=0.0.4; charset=utf-8", []byte(body))
	res.header.Set("Cache-Control", "no-store")
	return res
}

// residentMemory is the process's memory in use, in bytes: what the
// operating system says on Linux, what Go has asked for elsewhere.
func residentMemory() uint64 {
	if statm, err := os.ReadFile("/proc/self/statm"); err == nil {
		if fields := strings.Fields(string(statm)); len(fields) > 1 {
			if pages, err := strconv.ParseUint(fields[1], 10, 64); err == nil {
				return pages * uint64(os.Getpagesize())
			}
		}
	}
	var m runtime.MemStats
	runtime.ReadMemStats(&m)
	return m.Sys
}
