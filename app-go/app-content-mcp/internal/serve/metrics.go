package serve

import (
	"net/http"
	"time"

	"app-content-mcp/internal/metrics"
)

// Metrics records request counts by status class, selected status codes
// (429/503), response bytes and request duration into reg. It wraps the whole
// mux (including /health and /metrics); a GET /mcp SSE request is observed
// when the stream ends, so its duration covers the stream lifetime. A nil
// registry makes the middleware a no-op.
func Metrics(reg *metrics.Registry) func(http.Handler) http.Handler {
	if reg == nil {
		return func(next http.Handler) http.Handler { return next }
	}
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			start := time.Now()
			rec := newStatusRecorder(w)
			next.ServeHTTP(rec, r)
			reg.ObserveRequest(rec.status, time.Since(start), int64(rec.bytes))
		})
	}
}
