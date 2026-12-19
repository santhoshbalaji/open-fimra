// Package pollfetch classifies source retrieval failures and bounds recovery traffic.
package pollfetch

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

type Class string

const (
	DNS           Class = "dns"
	Timeout       Class = "timeout"
	Transport     Class = "transport"
	HTTPTransient Class = "http_transient"
	HTTPStatus    Class = "http_status"
	Decode        Class = "decode"
	Database      Class = "database"
	Cancelled     Class = "cancelled"
	Backoff       Class = "backoff"
)

var ErrBackoff = errors.New("source request skipped due to backoff")

// Failure preserves the cause for errors.Is/As. Its display text contains
// only a fixed operation and class, since client errors may include secrets.
type Failure struct {
	class Class
	op    string
	cause error
}

func (e *Failure) Error() string { return e.op + " (" + string(e.class) + ")" }
func (e *Failure) Unwrap() error { return e.cause }

func Wrap(class Class, op string, err error) error {
	if err == nil {
		return nil
	}
	return &Failure{class, op, err}
}

type StatusError struct {
	Operation  string
	Code       int
	RetryAfter time.Duration
}

func (e *StatusError) Error() string {
	return fmt.Sprintf("%s returned HTTP %d", e.Operation, e.Code)
}

func Status(op string, res *http.Response) *StatusError {
	return &StatusError{op, res.StatusCode, retryAfter(res.Header.Get("Retry-After"), time.Now())}
}

func retryAfter(value string, now time.Time) time.Duration {
	value = strings.TrimSpace(value)
	if seconds, err := strconv.ParseUint(value, 10, 64); err == nil || errors.Is(err, strconv.ErrRange) {
		const maxDelay = time.Duration(1<<63 - 1)
		if seconds > uint64(maxDelay/time.Second) {
			return maxDelay
		}
		return time.Duration(seconds) * time.Second
	}
	if at, err := http.ParseTime(value); err == nil && at.After(now) {
		return at.Sub(now)
	}
	return 0
}

// RequestError hides request details while preserving the transport cause.
func RequestError(op string, err error) error {
	var request *url.Error
	if errors.As(err, &request) {
		err = request.Err
	}
	class := Classify(err)
	if class == Decode {
		class = Transport
	}
	return Wrap(class, op, err)
}

func Classify(err error) Class {
	switch e := err.(type) {
	case nil:
		return ""
	case *Failure:
		return e.class
	case *StatusError:
		if e.Code == http.StatusTooManyRequests || (e.Code >= 500 && e.Code < 600) {
			return HTTPTransient
		}
		return HTTPStatus
	case *net.DNSError:
		return DNS
	case *net.OpError:
		class := Classify(e.Err)
		if class != Decode {
			return class
		}
		return Transport
	case *url.Error:
		class := Classify(e.Err)
		if class == Decode {
			return Transport
		}
		return class
	case interface{ Unwrap() []error }:
		for _, cause := range e.Unwrap() {
			if class := Classify(cause); class != Backoff && class != "" {
				return class
			}
		}
		return Backoff
	}
	switch err {
	case ErrBackoff:
		return Backoff
	case context.Canceled:
		return Cancelled
	case context.DeadlineExceeded:
		return Timeout
	case io.ErrUnexpectedEOF:
		return Transport
	}
	if e, ok := err.(interface{ Timeout() bool }); ok && e.Timeout() {
		return Timeout
	}
	if cause := errors.Unwrap(err); cause != nil {
		return Classify(cause)
	}
	return Decode
}

func (c Class) transient() bool {
	return c == DNS || c == Timeout || c == Transport || c == HTTPTransient
}
