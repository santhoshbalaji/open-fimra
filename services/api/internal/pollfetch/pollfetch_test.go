package pollfetch

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

func TestClassify(t *testing.T) {
	dns := &net.DNSError{Err: "fixture resolver unavailable", Name: "source.invalid", IsTemporary: true}
	tests := []struct {
		name string
		err  error
		want Class
	}{
		{"dns", dns, DNS},
		{"dial DNS", &url.Error{URL: "https://source.invalid/fixture-key", Err: &net.OpError{Op: "dial", Err: dns}}, DNS},
		{"deadline", fmt.Errorf("wrapped: %w", context.DeadlineExceeded), Timeout},
		{"client timeout", &url.Error{Err: &net.DNSError{IsTimeout: true}}, DNS},
		{"connection refused", &url.Error{Err: &net.OpError{Op: "dial", Err: syscall.ECONNREFUSED}}, Transport},
		{"broken response", io.ErrUnexpectedEOF, Transport},
		{"cancelled", context.Canceled, Cancelled},
		{"rate limit", &StatusError{Code: 429}, HTTPTransient},
		{"server failure", &StatusError{Code: 503}, HTTPTransient},
		{"auth", &StatusError{Code: 401}, HTTPStatus},
		{"other 4xx", &StatusError{Code: 404}, HTTPStatus},
		{"database", Wrap(Database, "write observations", syscall.ECONNREFUSED), Database},
		{"decoder", Wrap(Decode, "decode product", io.ErrUnexpectedEOF), Decode},
		{"skipped only", errors.Join(ErrBackoff, fmt.Errorf("page: %w", ErrBackoff)), Backoff},
		{"failed and skipped", fmt.Errorf("fetch: %w", errors.Join(ErrBackoff, dns)), DNS},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := Classify(tt.err); got != tt.want {
				t.Fatalf("got %q, want %q", got, tt.want)
			}
		})
	}
	err := RequestError("fetch product", tests[1].err)
	if !errors.Is(err, dns) || strings.Contains(err.Error(), "source.invalid") || strings.Contains(err.Error(), "fixture-key") {
		t.Fatalf("unexpected request error %v", err)
	}
}

func TestRetryAfter(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	for _, tt := range []struct {
		value string
		want  time.Duration
	}{
		{" 17 ", 17 * time.Second},
		{now.Add(23 * time.Second).Format(http.TimeFormat), 23 * time.Second},
		{now.Add(-time.Minute).Format(http.TimeFormat), 0},
		{"invalid", 0},
	} {
		if got := retryAfter(tt.value, now); got != tt.want {
			t.Errorf("Retry-After %q = %s, want %s", tt.value, got, tt.want)
		}
	}
}

func TestHTTPRetry(t *testing.T) {
	tests := []struct {
		name      string
		status    int
		after     string
		budget    time.Duration
		breakBody bool
		want      int32
		class     Class
	}{
		{name: "server recovers", status: 503, budget: 3 * time.Second, want: 2},
		{name: "respects server delay", status: 429, after: "1", budget: 3 * time.Second, want: 2},
		{name: "outside budget", status: 503, after: "15", budget: 3 * time.Second, want: 1, class: HTTPTransient},
		{name: "auth", status: 401, after: "60", budget: 3 * time.Second, want: 1, class: HTTPStatus},
		{name: "decode", status: 200, budget: 3 * time.Second, want: 1, class: Decode},
		{name: "interrupted body", status: 200, budget: 3 * time.Second, breakBody: true, want: 2},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var requests atomic.Int32
			var first, second atomic.Int64
			started := time.Now()
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if requests.Add(1) == 1 {
					first.Store(int64(time.Since(started)))
					w.Header().Set("Retry-After", tt.after)
					if tt.breakBody {
						w.Header().Set("Content-Length", "50")
					}
					w.WriteHeader(tt.status)
					fmt.Fprint(w, "invalid")
					return
				}
				second.Store(int64(time.Since(started)))
				fmt.Fprint(w, "ok")
			}))
			defer server.Close()
			g := NewGate(time.Now)
			ctx, cancel := context.WithTimeout(g.Context(t.Context()), tt.budget)
			defer cancel()
			req, err := http.NewRequestWithContext(ctx, http.MethodGet, server.URL+"/fixture-key", nil)
			if err != nil {
				t.Fatal(err)
			}
			_, err = Get(server.Client(), req, "fixture source", func(res *http.Response) (string, error) {
				if res.StatusCode != http.StatusOK {
					return "", Status("fixture source", res)
				}
				data, _ := io.ReadAll(res.Body)
				if string(data) != "ok" {
					return "", errors.New("invalid fixture response")
				}
				return string(data), nil
			})
			if Classify(err) != tt.class || requests.Load() != tt.want {
				t.Fatalf("got %d requests and %v, want %d and %q", requests.Load(), err, tt.want, tt.class)
			}
			delay := time.Duration(second.Load() - first.Load())
			if tt.want == 2 && (delay < 250*time.Millisecond || (tt.after == "1" && delay < time.Second)) {
				t.Fatalf("retried after %s", delay)
			}
			if tt.status == http.StatusUnauthorized {
				if _, _, ok := g.admit(req.URL.Hostname()); !ok {
					t.Fatal("authorization error opened the gate")
				}
			}
		})
	}
}

func TestGateBackoff(t *testing.T) {
	now := time.Now()
	g := NewGate(func() time.Time { return now })
	g.random = func(n time.Duration) time.Duration { return n }
	failure := &net.DNSError{Err: "fixture"}
	dns, host, ok := g.admit("first.invalid")
	if !ok {
		t.Fatal("healthy gate did not admit request")
	}
	g.complete(dns, host, []error{failure})
	dns, host, ok = g.admit("second.invalid")
	if !ok {
		t.Fatal("single failure opened gate")
	}
	g.complete(dns, host, []error{failure})

	for _, delay := range []time.Duration{time.Minute, 2 * time.Minute, 4 * time.Minute, 5 * time.Minute, 5 * time.Minute} {
		now = now.Add(delay - time.Nanosecond)
		if _, _, ok := g.admit("other.invalid"); ok {
			t.Fatalf("shared DNS gate opened before %s", delay)
		}
		now = now.Add(time.Nanosecond)
		dns, host, ok = g.admit("other.invalid")
		if !ok || !dns.probe {
			t.Fatalf("expected DNS probe after %s", delay)
		}
		g.complete(dns, host, []error{failure})
	}
	now = now.Add(maxBackoff)
	dns, host, ok = g.admit("other.invalid")
	if !ok || !dns.probe {
		t.Fatal("expected recovery probe")
	}
	g.complete(dns, host, []error{nil})
	if dns, host, ok := g.admit("first.invalid"); !ok || dns.probe || host.probe {
		t.Fatal("successful probe did not return gate to healthy")
	}
}

func TestGateConcurrentProbe(t *testing.T) {
	for _, shared := range []bool{true, false} {
		name := "host"
		if shared {
			name = "DNS"
		}
		t.Run(name, func(t *testing.T) {
			now := time.Now()
			g := NewGate(func() time.Time { return now })
			g.random = func(n time.Duration) time.Duration { return n }
			dns, host, _ := g.admit("first.invalid")
			staleDNS, staleHost, _ := g.admit("first.invalid")
			var failure error = &StatusError{Code: 503}
			if shared {
				failure = &net.DNSError{Err: "fixture"}
			}
			g.complete(dns, host, []error{failure, failure})
			g.complete(staleDNS, staleHost, []error{nil})
			if _, _, ok := g.admit("first.invalid"); ok {
				t.Fatal("stale in-flight success reopened gate")
			}
			if _, _, ok := g.admit("independent.invalid"); ok == shared {
				t.Fatal("wrong dependency scope")
			}
			now = now.Add(time.Minute)
			var wg sync.WaitGroup
			var probes atomic.Int32
			release := make(chan struct{})
			attempted := make(chan struct{}, 32)
			for range cap(attempted) {
				wg.Go(func() {
					key := "first.invalid"
					if shared {
						key = "independent.invalid"
					}
					dns, host, ok := g.admit(key)
					attempted <- struct{}{}
					if ok {
						probes.Add(1)
						<-release
						g.complete(dns, host, []error{nil})
					}
				})
			}
			for range cap(attempted) {
				<-attempted
			}
			close(release)
			wg.Wait()
			if got := probes.Load(); got != 1 {
				t.Fatalf("admitted %d probes, want 1", got)
			}
		})
	}
}
