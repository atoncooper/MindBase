package serve

import (
	"errors"
	"io"
	"net"
	"net/http"
	"sync"
	"time"

	"app-content-mcp/internal/metrics"
)

// BodyReadDeadline bounds how long a handler may spend reading the request
// body. The http.Server also sets ReadTimeout, but this middleware applies the
// budget explicitly from the moment the handler starts, keeping the upload
// bound independent of header-read time and making it testable through the
// standard http.ResponseController hook.
//
// Only methods that normally carry a request body (POST/PUT/PATCH) are bound:
// GET /mcp is the long-lived SSE listening stream and DELETE/HEAD are bodyless,
// so they must not get a read deadline. The deadline is intentionally not
// cleared when the handler returns: net/http clears it itself as soon as the
// request body reaches EOF (streaming/slow handlers stay unbounded after that),
// and resets read deadlines at the start of the next request on a reused
// connection. Keeping it in place also bounds net/http's post-handler body
// drain when a handler returned before consuming the body. Writers that do
// not support deadlines (e.g. httptest.ResponseRecorder) are left to net/http's
// ReadTimeout and BodyCap.
//
// A timeout read error is reported to the metrics registry as
// kind="body_read"; the handler (mcp-go) turns the read failure into its
// existing JSON-RPC parse-error response, so the wire protocol is unchanged.
func BodyReadDeadline(timeout time.Duration, reg *metrics.Registry) func(http.Handler) http.Handler {
	if timeout <= 0 {
		return func(next http.Handler) http.Handler { return next }
	}
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if !requestMayHaveBody(r) {
				next.ServeHTTP(w, r)
				return
			}
			rc := http.NewResponseController(w)
			if err := rc.SetReadDeadline(time.Now().Add(timeout)); err != nil {
				// The writer cannot carry a connection deadline; net/http's
				// ReadTimeout and BodyCap still apply in production.
				next.ServeHTTP(w, r)
				return
			}

			if reg != nil && r.Body != nil && r.Body != http.NoBody {
				r.Body = &timeoutObservingBody{
					ReadCloser: r.Body,
					onTimeout:  func() { reg.RecordTimeout("body_read") },
				}
			}
			next.ServeHTTP(w, r)
		})
	}
}

func requestMayHaveBody(r *http.Request) bool {
	if r.Body == nil || r.Body == http.NoBody {
		return false
	}
	switch r.Method {
	case http.MethodPost, http.MethodPut, http.MethodPatch:
		return true
	default:
		return false
	}
}

// timeoutObservingBody reports the first timeout read error to the metrics
// registry without changing the bytes or error returned to the handler.
type timeoutObservingBody struct {
	io.ReadCloser
	onTimeout func()
	once      sync.Once
}

func (b *timeoutObservingBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	if err != nil && isTimeoutError(err) {
		b.once.Do(b.onTimeout)
	}
	return n, err
}

func isTimeoutError(err error) bool {
	var ne net.Error
	return errors.As(err, &ne) && ne.Timeout()
}
