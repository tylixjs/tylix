package trace

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"
)

func TestFromEnv(t *testing.T) {
	get := func(m map[string]string) func(string) string { return func(k string) string { return m[k] } }
	if s, err := FromEnv(get(nil)); s != nil || err != nil {
		t.Fatalf("off by default: %v %v", s, err)
	}
	s, err := FromEnv(get(map[string]string{
		"OTEL_EXPORTER_OTLP_ENDPOINT": "http://c:4318/", "OTEL_EXPORTER_OTLP_HEADERS": "x-api-key=a%20b, x=1",
		"APP_NAME": "Shop", "OTEL_TRACES_SAMPLER_ARG": "0.25",
	}))
	if err != nil || s.URL != "http://c:4318/v1/traces" || s.Headers["x-api-key"] != "a b" || s.Headers["x"] != "1" || s.Service != "Shop" || s.Ratio != 0.25 {
		t.Fatalf("%+v %v", s, err)
	}
	for _, bad := range []map[string]string{
		{"OTEL_EXPORTER_OTLP_ENDPOINT": "localhost:4318"},
		{"OTEL_EXPORTER_OTLP_ENDPOINT": "http://c", "OTEL_TRACES_SAMPLER_ARG": "2"},
	} {
		if _, err := FromEnv(get(bad)); err == nil {
			t.Errorf("%v: no error", bad)
		}
	}
}

func TestParse(t *testing.T) {
	good := "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
	if _, _, sampled, ok := parse(good); !ok || !sampled {
		t.Fatal("a valid header")
	}
	for _, bad := range []string{
		"", "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7", "ff" + good[2:], good + "x",
		"00-00000000000000000000000000000000-00f067aa0ba902b7-01", "00-4BF92F3577B34DA6A3CE929D0E0E4736-00f067aa0ba902b7-01",
		"00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01",
	} {
		if _, _, _, ok := parse(bad); ok {
			t.Errorf("%q was taken", bad)
		}
	}
}

func TestSpans(t *testing.T) {
	var nothing *Span
	nothing.Set("a", 1)
	nothing.Fail(errors.New("x"))
	nothing.End() // off: no span, no panic

	var mu sync.Mutex
	spans := map[string]wireSpan{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			ResourceSpans []struct{ ScopeSpans []struct{ Spans []wireSpan } }
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
		}
		mu.Lock()
		defer mu.Unlock()
		for _, s := range body.ResourceSpans[0].ScopeSpans[0].Spans {
			spans[s.Name] = s
		}
	}))
	defer server.Close()
	Configure(&Settings{URL: server.URL, Service: "t", Ratio: 1, Every: time.Hour}, nil)
	defer Configure(nil, nil)

	ctx, outer := Start(context.Background(), "outer")
	inner, span := Start(ctx, "inner", "n", 3)
	Query(inner, "postgres", "select * from t where id = ?", time.Millisecond, errors.New("gone"))
	Query(context.Background(), "postgres", "DELETE FROM t", 0, nil)
	span.End()
	span.End()
	outer.End()
	_, ignored := StartKind(context.Background(), Server, "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-00", "ignored")
	ignored.End()
	Flush()

	mu.Lock()
	defer mu.Unlock()
	if len(spans) != 3 {
		t.Fatalf("spans: %v", spans)
	}
	if spans["inner"].ParentSpanID != spans["outer"].SpanID || spans["SELECT"].ParentSpanID != spans["inner"].SpanID || spans["SELECT"].TraceID != spans["outer"].TraceID {
		t.Errorf("not nested: %v", spans)
	}
	if s := spans["SELECT"].Status; s == nil || s.Code != 2 || s.Message != "gone" {
		t.Errorf("status: %+v", s)
	}
}
