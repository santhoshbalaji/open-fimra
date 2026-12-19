package pollfetch

import (
	"io"
	"net/http"
)

// Get retries a request through response reading, so connection failures in
// the body are recoverable even when a parser replaces the read error.
func Get[T any](client *http.Client, req *http.Request, op string, read func(*http.Response) (T, error)) (T, error) {
	return Retry(req.Context(), req.URL.Hostname(), func() (T, error) {
		res, err := client.Do(req.Clone(req.Context()))
		if err != nil {
			var zero T
			return zero, RequestError(op, err)
		}
		defer res.Body.Close()
		body := &Body{ReadCloser: res.Body}
		res.Body = body
		result, err := read(res)
		if body.Err != nil {
			return result, RequestError(op+" response body", body.Err)
		}
		return result, err
	})
}

// Body captures read errors before they reach a decoder. EOF is the usual
// end of an HTTP body. A decoder can still report a truncated document.
type Body struct {
	io.ReadCloser
	Err error
}

func (b *Body) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	if err != nil && err != io.EOF {
		b.Err = err
	}
	return n, err
}
