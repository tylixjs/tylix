package router

// Matcher benchmarks (docs/roadmap/ROUTER.md, section 10), standard
// library only: this Router, net/http's ServeMux (Go 1.22 patterns) and
// the in-order scan Go pages used before RT3. Tables and cases are the
// ones in bench/router/run.mjs.
//
//	go test ./router -run '^$' -bench . -benchmem -count 7

import (
	"fmt"
	"net/http"
	"strings"
	"testing"
)

func benchTable(n int) []string {
	routes := make([]string, 0, n+3)
	for i := 0; len(routes) < n; i++ {
		routes = append(routes,
			fmt.Sprintf("/r%d/about", i),
			fmt.Sprintf("/r%d/posts/:id", i),
			fmt.Sprintf("/api/v1/r%d/:team/members/:id", i),
			fmt.Sprintf("/r%d/posts/:id/edit", i))
	}
	return routes[:n]
}

func benchCases(n int) [][2]string {
	mid := n / 8
	return [][2]string{
		{"static", fmt.Sprintf("/r%d/about", mid)},
		{"param", fmt.Sprintf("/r%d/posts/42", mid)},
		{"deep", fmt.Sprintf("/api/v1/r%d/core/members/7", mid)},
		{"miss", fmt.Sprintf("/r%d/nothing/here", mid)},
	}
}

// The page matcher before RT3: every pattern in order, segment by segment.
func naiveScan(routes []string) func(string) int {
	split := make([][]string, len(routes))
	for i, r := range routes {
		split[i] = strings.Split(r, "/")
	}
	return func(path string) int {
		parts := strings.Split(path, "/")
	next:
		for i, segs := range split {
			if len(segs) != len(parts) {
				continue
			}
			for j, s := range segs {
				if strings.HasPrefix(s, ":") {
					if parts[j] == "" {
						continue next
					}
				} else if s != parts[j] {
					continue next
				}
			}
			return i
		}
		return -1
	}
}

func muxPattern(p string) string {
	segs := strings.Split(p, "/")
	for i, s := range segs {
		if strings.HasPrefix(s, ":") {
			segs[i] = "{" + s[1:] + "}"
		}
	}
	return "GET " + strings.Join(segs, "/")
}

func BenchmarkMatch(b *testing.B) {
	noop := http.HandlerFunc(func(http.ResponseWriter, *http.Request) {})
	for _, n := range []int{100, 1000, 10000} {
		routes := benchTable(n)
		r, err := New(routes...)
		if err != nil {
			b.Fatal(err)
		}
		mux := http.NewServeMux()
		for _, p := range routes {
			mux.Handle(muxPattern(p), noop)
		}
		scan := naiveScan(routes)
		for _, c := range benchCases(n) {
			path := c[1]
			req, _ := http.NewRequest(http.MethodGet, "http://x"+path, nil)
			b.Run(fmt.Sprintf("tylix/%d/%s", n, c[0]), func(b *testing.B) {
				for i := 0; i < b.N; i++ {
					_ = r.Find(path)
				}
			})
			b.Run(fmt.Sprintf("servemux/%d/%s", n, c[0]), func(b *testing.B) {
				for i := 0; i < b.N; i++ {
					_, _ = mux.Handler(req)
				}
			})
			b.Run(fmt.Sprintf("scan/%d/%s", n, c[0]), func(b *testing.B) {
				for i := 0; i < b.N; i++ {
					_ = scan(path)
				}
			})
		}
	}
}

func BenchmarkBuild(b *testing.B) {
	for _, n := range []int{100, 1000, 10000} {
		routes := benchTable(n)
		b.Run(fmt.Sprintf("tylix/%d", n), func(b *testing.B) {
			for i := 0; i < b.N; i++ {
				if _, err := New(routes...); err != nil {
					b.Fatal(err)
				}
			}
		})
		b.Run(fmt.Sprintf("servemux/%d", n), func(b *testing.B) {
			noop := http.HandlerFunc(func(http.ResponseWriter, *http.Request) {})
			for i := 0; i < b.N; i++ {
				mux := http.NewServeMux()
				for _, p := range routes {
					mux.Handle(muxPattern(p), noop)
				}
			}
		})
	}
}
