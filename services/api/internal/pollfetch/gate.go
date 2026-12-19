package pollfetch

import (
	"context"
	"errors"
	"math/rand/v2"
	"sync"
	"time"
)

const maxBackoff = 5 * time.Minute

type gateKey struct{}

var processGate = NewGate(time.Now)

// Enable shares network health across the four source pollers in this process.
func Enable(ctx context.Context) context.Context {
	if Enabled(ctx) {
		return ctx
	}
	return processGate.Context(ctx)
}

func Enabled(ctx context.Context) bool {
	_, ok := ctx.Value(gateKey{}).(*Gate)
	return ok
}

type dependency struct {
	generation uint64
	failures   int
	step       int
	until      time.Time
	probing    bool
}

// Gate coordinates retries across callers in one process.
type Gate struct {
	mu     sync.Mutex
	now    func() time.Time
	random func(time.Duration) time.Duration
	dns    dependency
	hosts  map[string]*dependency
}

func NewGate(now func() time.Time) *Gate {
	return &Gate{now: now, random: rand.N[time.Duration], hosts: make(map[string]*dependency)}
}

func (g *Gate) Context(ctx context.Context) context.Context {
	return context.WithValue(ctx, gateKey{}, g)
}

type admission struct {
	dep        *dependency
	generation uint64
	probe      bool
}

func (d *dependency) ready(now time.Time) bool {
	return !d.probing && !now.Before(d.until)
}

func (d *dependency) admit() admission {
	d.probing = !d.until.IsZero()
	return admission{d, d.generation, d.probing}
}

func (g *Gate) admit(host string) (dns, upstream admission, ok bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	d := g.hosts[host]
	if d == nil {
		d = &dependency{}
		g.hosts[host] = d
	}
	now := g.now()
	if !g.dns.ready(now) || !d.ready(now) {
		return dns, upstream, false
	}
	return g.dns.admit(), d.admit(), true
}

func (g *Gate) finish(a admission, failures int, healthy bool, cooldown time.Duration) {
	d := a.dep
	// A request that was in flight before the gate opened cannot close it.
	if a.generation != d.generation {
		return
	}
	d.probing = false
	if healthy {
		*d = dependency{generation: d.generation}
		return
	}
	d.failures = min(d.failures+failures, 2)
	if cooldown <= 0 && (failures == 0 || (!a.probe && d.failures < 2)) {
		return
	}
	delay := min(time.Minute<<d.step, maxBackoff)
	delay = delay - delay/5 + g.random(delay/5)
	d.until = g.now().Add(min(max(delay, cooldown), maxBackoff))
	d.step = min(d.step+1, 3)
	d.generation++
}

func retryDelay(err error) time.Duration {
	var status *StatusError
	if Classify(err) == HTTPTransient && errors.As(err, &status) {
		return status.RetryAfter
	}
	return 0
}

func (g *Gate) complete(dns, host admission, attempts []error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	last := attempts[len(attempts)-1]
	class := Classify(last)
	responded := class == "" || class == HTTPStatus || class == HTTPTransient || class == Decode
	var dnsFailures, hostFailures int
	for _, err := range attempts {
		c := Classify(err)
		switch {
		case c == DNS:
			dnsFailures++
		case c.transient():
			hostFailures++
		}
	}
	if dns.probe && (class == Timeout || class == Transport) {
		// An ambiguous probe has not shown that the resolver is usable.
		dnsFailures++
	}
	g.finish(dns, dnsFailures, responded, 0)
	g.finish(host, hostFailures, responded && class != HTTPTransient, retryDelay(last))
}

// Retry executes a logical HTTP request. A half-open probe gets one attempt.
// Callers opt in with Enable so backfills and credential tests keep their own
// retry policy.
func Retry[T any](ctx context.Context, host string, request func() (T, error)) (T, error) {
	var zero T
	if err := ctx.Err(); err != nil {
		return zero, err
	}
	g, ok := ctx.Value(gateKey{}).(*Gate)
	if !ok {
		return request()
	}
	dns, upstream, ok := g.admit(host)
	if !ok {
		return zero, ErrBackoff
	}
	result, err := request()
	attempts := []error{err}
	if Classify(err).transient() && !dns.probe && !upstream.probe && ctx.Err() == nil {
		delay := max(250*time.Millisecond+g.random(250*time.Millisecond), retryDelay(err))
		deadline, hasDeadline := ctx.Deadline()
		if (hasDeadline && delay < time.Until(deadline)) || (!hasDeadline && delay <= maxBackoff) {
			timer := time.NewTimer(delay)
			select {
			case <-timer.C:
				if ctx.Err() == nil {
					result, err = request()
					attempts = append(attempts, err)
				}
			case <-ctx.Done():
			}
			timer.Stop()
		}
	}
	g.complete(dns, upstream, attempts)
	if ctx.Err() != nil && err != nil {
		return result, ctx.Err()
	}
	return result, err
}
