package serve

import (
	"net/http"
	"sync"

	"app-content-mcp/internal/config"
	"app-content-mcp/internal/identity"
	"app-content-mcp/internal/metrics"
)

// ConcurrencyOptions configures the two independent in-flight gates applied
// AFTER auth:
//
//	tool   — short requests (anything except GET /mcp): MaxTool globally and
//	         MaxToolPerUID per acting uid.
//	stream — long-lived GET /mcp SSE listeners: MaxStream globally and
//	         MaxStreamPerUID per acting uid.
//
// The per-uid caps are always positive (defaulted and clamped to the global
// cap), so one tenant's slow calls cannot occupy the entire global budget.
// Excess requests are rejected non-blocking with 503 + Retry-After, matching
// Inflight. Service-mode requests and admin-issued external keys key on the
// authenticated uid (the external key's boundUid); static bearer-mode requests
// (no uid in ctx) share the DefaultUID bucket.
type ConcurrencyOptions struct {
	// MaxTool is the global cap for short /mcp requests.
	MaxTool int
	// MaxToolPerUID is the per-identity cap for short /mcp requests.
	MaxToolPerUID int
	// MaxStream is the global cap for GET /mcp SSE streams.
	MaxStream int
	// MaxStreamPerUID is the per-identity cap for GET /mcp SSE streams.
	MaxStreamPerUID int
	// DefaultUID is the acting uid for static bearer-mode requests (no uid in ctx).
	DefaultUID int64
	// Metrics receives active gauges and rejection counters (nil disables).
	Metrics *metrics.Registry
}

// Concurrency builds the separated in-flight middleware. It keeps the old
// Inflight(max) function intact for callers/tests that only need a single
// global cap.
func Concurrency(opts ConcurrencyOptions) func(http.Handler) http.Handler {
	maxTool := opts.MaxTool
	if maxTool < 1 {
		maxTool = config.DefaultMaxInflight
	}
	maxToolPerUID := opts.MaxToolPerUID
	if maxToolPerUID < 1 {
		maxToolPerUID = config.DefaultMaxInflightPerUID
	}
	maxStream := opts.MaxStream
	if maxStream < 1 {
		maxStream = config.DefaultMaxStreamInflight
	}
	maxStreamPerUID := opts.MaxStreamPerUID
	if maxStreamPerUID < 1 {
		maxStreamPerUID = config.DefaultMaxStreamInflightPerUID
	}

	toolGate := newInflightGate("tool", maxTool, maxToolPerUID, opts.Metrics)
	streamGate := newInflightGate("stream", maxStream, maxStreamPerUID, opts.Metrics)

	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			uid, ok := identity.FromContext(r.Context())
			if !ok || uid <= 0 {
				uid = opts.DefaultUID
			}
			if uid < 0 {
				uid = 0
			}

			// GET /mcp is the MCP streamable-HTTP SSE listening stream; every
			// other method (POST tool calls, DELETE session teardown) is short.
			gate := toolGate
			if r.Method == http.MethodGet {
				gate = streamGate
			}

			release, scope := gate.tryAcquire(uid)
			if release == nil {
				if opts.Metrics != nil {
					opts.Metrics.RecordInflightRejection(gate.kind, scope)
				}
				w.Header().Set("Retry-After", "1")
				if scope == "uid" {
					writeDetail(w, http.StatusServiceUnavailable, "too many concurrent requests for this user, retry later")
				} else {
					writeDetail(w, http.StatusServiceUnavailable, "server busy, retry later")
				}
				return
			}
			defer release()
			next.ServeHTTP(w, r)
		})
	}
}

// inflightGate enforces a global and a per-identity in-flight cap. The per-uid
// map only holds uids with at least one active request (entries are deleted at
// zero), so its size is bounded by the number of concurrently active uids, not
// by the number of uid values ever seen.
type inflightGate struct {
	kind      string
	maxGlobal int
	maxPerUID int
	metrics   *metrics.Registry

	mu     sync.Mutex
	global int
	perUID map[int64]int
}

func newInflightGate(kind string, maxGlobal, maxPerUID int, reg *metrics.Registry) *inflightGate {
	if maxPerUID > maxGlobal {
		maxPerUID = maxGlobal
	}
	return &inflightGate{
		kind:      kind,
		maxGlobal: maxGlobal,
		maxPerUID: maxPerUID,
		metrics:   reg,
		perUID:    make(map[int64]int),
	}
}

// tryAcquire reserves a slot or returns a rejection scope ("uid" or "global").
// The per-uid check runs first so a tenant at its own cap gets the per-user
// response even when the global pool happens to be full.
func (g *inflightGate) tryAcquire(uid int64) (release func(), scope string) {
	g.mu.Lock()
	if g.perUID[uid] >= g.maxPerUID {
		g.mu.Unlock()
		return nil, "uid"
	}
	if g.global >= g.maxGlobal {
		g.mu.Unlock()
		return nil, "global"
	}
	g.global++
	g.perUID[uid]++
	g.mu.Unlock()

	if g.metrics != nil {
		g.metrics.ActiveAdd(g.kind, 1)
	}
	// once guards against a double release if a future caller defers the same
	// closure twice.
	var once sync.Once
	return func() {
		once.Do(func() {
			g.mu.Lock()
			g.global--
			if n := g.perUID[uid]; n <= 1 {
				delete(g.perUID, uid)
			} else {
				g.perUID[uid] = n - 1
			}
			g.mu.Unlock()
			if g.metrics != nil {
				g.metrics.ActiveAdd(g.kind, -1)
			}
		})
	}, ""
}
