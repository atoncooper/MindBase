// Package metrics provides the process-local counters and gauges exposed on
// the unauthenticated /metrics endpoint of app-content-mcp in Prometheus text
// exposition format.
//
// The registry is designed for bounded cardinality and a fast path without a
// global lock: fixed counters are atomics, and only the per-tool series map
// takes a mutex (capped at maxToolSeries entries; overflow aggregates under
// "other"). No request ids, uids, credentials, tool arguments or user content
// ever appear in labels.
package metrics

import (
	"io"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	// maxToolSeries bounds the per-tool label set. Tool names are a fixed
	// registration-time constant (12 today); the cap is defense in depth.
	maxToolSeries = 64
	otherTool     = "other"

	numRequestDurationBuckets = 12
)

// requestDurationBuckets are the fixed histogram upper bounds (seconds).
// Fixed buckets keep the exposition bounded and cheap to compute.
var requestDurationBuckets = [numRequestDurationBuckets]float64{
	0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30,
}

var (
	statusClasses   = [...]string{"2xx", "3xx", "4xx", "5xx", "other"}
	activeKinds     = [...]string{"global", "tool", "stream"}
	rejectionKinds  = [...]string{"tool", "stream"}
	rejectionScopes = [...]string{"global", "uid"}
	toolOutcomes    = [...]string{"ok", "tool_error", "failed", "denied"}
)

const (
	status2xx = iota
	status3xx
	status4xx
	status5xx
	statusOther
)

const (
	activeGlobal = iota
	activeTool
	activeStream
)

const (
	kindTool = iota
	kindStream
)

const (
	scopeGlobal = iota
	scopeUID
)

const (
	outcomeOK = iota
	outcomeToolError
	outcomeFailed
	outcomeDenied
)

// toolSeries holds the per-tool counters. Fields are atomics so Render never
// blocks tool calls after the bounded map lookup.
type toolSeries struct {
	calls         [len(toolOutcomes)]atomic.Uint64
	durationNanos atomic.Uint64
	durationCount atomic.Uint64
}

func (s *toolSeries) totalCalls() uint64 {
	var n uint64
	for i := range s.calls {
		n += s.calls[i].Load()
	}
	return n
}

// Registry is safe for concurrent use. Construct it with New; a nil *Registry
// is also safe to call (every method is a no-op) so callers can leave metrics
// disabled without branchy wiring.
type Registry struct {
	requests     [len(statusClasses)]atomic.Uint64
	responses429 atomic.Uint64
	responses503 atomic.Uint64

	bodyReadTimeouts atomic.Uint64

	responseBytes        atomic.Uint64
	requestDurationCount atomic.Uint64
	requestDurationNanos atomic.Uint64
	durationBuckets      [numRequestDurationBuckets]atomic.Uint64

	active             [len(activeKinds)]atomic.Int64
	inflightRejections [len(rejectionKinds) * len(rejectionScopes)]atomic.Uint64

	toolMu       sync.Mutex
	tools        map[string]*toolSeries
	toolOverflow *toolSeries
}

// New creates an empty registry.
func New() *Registry {
	return &Registry{
		tools:        make(map[string]*toolSeries),
		toolOverflow: &toolSeries{},
	}
}

// ObserveRequest records one completed HTTP request: status class, selected
// status codes (429/503), response bytes and duration. SSE requests complete
// when the stream ends, so their duration covers the stream lifetime.
func (r *Registry) ObserveRequest(status int, duration time.Duration, responseBytes int64) {
	if r == nil {
		return
	}
	r.requests[statusClass(status)].Add(1)
	switch status {
	case http.StatusTooManyRequests:
		r.responses429.Add(1)
	case http.StatusServiceUnavailable:
		r.responses503.Add(1)
	}
	if responseBytes > 0 {
		r.responseBytes.Add(uint64(responseBytes))
	}
	if duration < 0 {
		duration = 0
	}
	r.requestDurationCount.Add(1)
	r.requestDurationNanos.Add(uint64(duration))
	seconds := duration.Seconds()
	for i, upper := range requestDurationBuckets {
		// Buckets are stored cumulatively (Prometheus histogram convention).
		if seconds <= upper {
			r.durationBuckets[i].Add(1)
		}
	}
}

// RecordTimeout records one request-handling timeout. Supported kind:
// "body_read" (the request body read deadline fired); other kinds are ignored
// so the label set stays bounded.
func (r *Registry) RecordTimeout(kind string) {
	if r == nil || kind != "body_read" {
		return
	}
	r.bodyReadTimeouts.Add(1)
}

// ActiveAdd adjusts the in-flight gauge for one /mcp request kind ("tool" or
// "stream"). It also maintains the "global" total (tool + stream).
func (r *Registry) ActiveAdd(kind string, delta int) {
	if r == nil || delta == 0 {
		return
	}
	var idx int
	switch kind {
	case "tool":
		idx = activeTool
	case "stream":
		idx = activeStream
	default:
		return
	}
	r.active[activeGlobal].Add(int64(delta))
	r.active[idx].Add(int64(delta))
}

// RecordInflightRejection records one /mcp request rejected by the
// concurrency gate. kind is "tool" or "stream"; scope is "global" or "uid".
func (r *Registry) RecordInflightRejection(kind, scope string) {
	if r == nil {
		return
	}
	var ki int
	switch kind {
	case "tool":
		ki = kindTool
	case "stream":
		ki = kindStream
	default:
		return
	}
	var si int
	switch scope {
	case "global":
		si = scopeGlobal
	case "uid":
		si = scopeUID
	default:
		return
	}
	r.inflightRejections[ki*len(rejectionScopes)+si].Add(1)
}

// RecordToolCall records one MCP tool handler invocation. outcome is one of
// "ok", "tool_error" (CallToolResult.IsError), "failed" (handler error/panic)
// or "denied" (bearer allowlist). Unknown values aggregate as "failed". Tool
// names beyond maxToolSeries aggregate under "other".
func (r *Registry) RecordToolCall(tool string, duration time.Duration, outcome string) {
	if r == nil {
		return
	}
	if tool == "" {
		tool = otherTool
	}
	if duration < 0 {
		duration = 0
	}

	r.toolMu.Lock()
	if r.tools == nil {
		r.tools = make(map[string]*toolSeries)
	}
	if r.toolOverflow == nil {
		r.toolOverflow = &toolSeries{}
	}
	var s *toolSeries
	if tool == otherTool {
		s = r.toolOverflow
	} else {
		s = r.tools[tool]
		if s == nil {
			if len(r.tools) >= maxToolSeries {
				s = r.toolOverflow
			} else {
				s = &toolSeries{}
				r.tools[tool] = s
			}
		}
	}
	r.toolMu.Unlock()

	s.calls[outcomeIndex(outcome)].Add(1)
	s.durationNanos.Add(uint64(duration))
	s.durationCount.Add(1)
}

func outcomeIndex(outcome string) int {
	switch outcome {
	case "ok":
		return outcomeOK
	case "tool_error":
		return outcomeToolError
	case "denied":
		return outcomeDenied
	default:
		return outcomeFailed
	}
}

func statusClass(status int) int {
	switch {
	case status >= 200 && status < 300:
		return status2xx
	case status >= 300 && status < 400:
		return status3xx
	case status >= 400 && status < 500:
		return status4xx
	case status >= 500 && status < 600:
		return status5xx
	default:
		return statusOther
	}
}

type toolSnapshot struct {
	name   string
	series *toolSeries
}

// toolSnapshots copies the bounded per-tool series pointers under the map
// lock, then lets Render read their atomics without holding the lock.
func (r *Registry) toolSnapshots() []toolSnapshot {
	r.toolMu.Lock()
	defer r.toolMu.Unlock()
	names := make([]string, 0, len(r.tools))
	for name := range r.tools {
		names = append(names, name)
	}
	sort.Strings(names)
	out := make([]toolSnapshot, 0, len(names)+1)
	for _, name := range names {
		out = append(out, toolSnapshot{name: name, series: r.tools[name]})
	}
	if r.toolOverflow != nil && r.toolOverflow.totalCalls() > 0 {
		out = append(out, toolSnapshot{name: otherTool, series: r.toolOverflow})
	}
	return out
}

// Render returns the Prometheus text exposition (format 0.0.4) for the current
// registry snapshot.
func (r *Registry) Render() string {
	if r == nil {
		return ""
	}
	var b strings.Builder

	b.WriteString("# HELP contentmcp_active_requests Admitted /mcp requests currently in flight, by kind (global = tool + stream).\n")
	b.WriteString("# TYPE contentmcp_active_requests gauge\n")
	for i, kind := range activeKinds {
		writeInt(&b, "contentmcp_active_requests", []string{label("kind", kind)}, r.active[i].Load())
	}

	b.WriteString("# HELP contentmcp_requests_total HTTP requests handled, by response status class.\n")
	b.WriteString("# TYPE contentmcp_requests_total counter\n")
	for i, class := range statusClasses {
		writeUint(&b, "contentmcp_requests_total", []string{label("status_class", class)}, r.requests[i].Load())
	}

	b.WriteString("# HELP contentmcp_responses_total Selected HTTP status codes (429 rate limited, 503 busy).\n")
	b.WriteString("# TYPE contentmcp_responses_total counter\n")
	writeUint(&b, "contentmcp_responses_total", []string{label("code", "429")}, r.responses429.Load())
	writeUint(&b, "contentmcp_responses_total", []string{label("code", "503")}, r.responses503.Load())

	b.WriteString("# HELP contentmcp_inflight_rejections_total /mcp requests rejected by the concurrency gates, by kind and scope.\n")
	b.WriteString("# TYPE contentmcp_inflight_rejections_total counter\n")
	for ki, kind := range rejectionKinds {
		for si, scope := range rejectionScopes {
			writeUint(&b, "contentmcp_inflight_rejections_total",
				[]string{label("kind", kind), label("scope", scope)},
				r.inflightRejections[ki*len(rejectionScopes)+si].Load())
		}
	}

	b.WriteString("# HELP contentmcp_timeouts_total Request handling timeouts, by kind.\n")
	b.WriteString("# TYPE contentmcp_timeouts_total counter\n")
	writeUint(&b, "contentmcp_timeouts_total", []string{label("kind", "body_read")}, r.bodyReadTimeouts.Load())

	b.WriteString("# HELP contentmcp_response_bytes_total Response body bytes written (includes SSE frames).\n")
	b.WriteString("# TYPE contentmcp_response_bytes_total counter\n")
	writeUint(&b, "contentmcp_response_bytes_total", nil, r.responseBytes.Load())

	durationCount := r.requestDurationCount.Load()
	b.WriteString("# HELP contentmcp_request_duration_seconds HTTP request duration (SSE requests span the stream lifetime).\n")
	b.WriteString("# TYPE contentmcp_request_duration_seconds histogram\n")
	for i, upper := range requestDurationBuckets {
		writeUint(&b, "contentmcp_request_duration_seconds_bucket",
			[]string{label("le", strconv.FormatFloat(upper, 'g', -1, 64))},
			r.durationBuckets[i].Load())
	}
	writeUint(&b, "contentmcp_request_duration_seconds_bucket", []string{label("le", "+Inf")}, durationCount)
	writeFloat(&b, "contentmcp_request_duration_seconds_sum", nil, nanosToSeconds(r.requestDurationNanos.Load()))
	writeUint(&b, "contentmcp_request_duration_seconds_count", nil, durationCount)

	snapshots := r.toolSnapshots()
	b.WriteString("# HELP contentmcp_tool_calls_total MCP tool handler invocations, by tool and outcome.\n")
	b.WriteString("# TYPE contentmcp_tool_calls_total counter\n")
	for _, snap := range snapshots {
		for oi, outcome := range toolOutcomes {
			writeUint(&b, "contentmcp_tool_calls_total",
				[]string{label("tool", snap.name), label("outcome", outcome)},
				snap.series.calls[oi].Load())
		}
	}

	b.WriteString("# HELP contentmcp_tool_call_duration_seconds MCP tool handler duration, by tool (all outcomes).\n")
	b.WriteString("# TYPE contentmcp_tool_call_duration_seconds summary\n")
	for _, snap := range snapshots {
		writeFloat(&b, "contentmcp_tool_call_duration_seconds_sum",
			[]string{label("tool", snap.name)}, nanosToSeconds(snap.series.durationNanos.Load()))
		writeUint(&b, "contentmcp_tool_call_duration_seconds_count",
			[]string{label("tool", snap.name)}, snap.series.durationCount.Load())
	}

	return b.String()
}

// Handler serves the registry in Prometheus text format. GET and HEAD are
// accepted; other methods get 405. It is mounted unauthenticated because the
// payload contains only aggregate counters (no credentials, uids or content).
func (r *Registry) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.Method != http.MethodGet && req.Method != http.MethodHead {
			w.Header().Set("Allow", "GET, HEAD")
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		if req.Method == http.MethodHead {
			return
		}
		_, _ = io.WriteString(w, r.Render())
	})
}

func nanosToSeconds(nanos uint64) float64 {
	return float64(nanos) / float64(time.Second)
}

func label(name, value string) string {
	return name + "=\"" + escapeLabel(value) + "\""
}

var labelReplacer = strings.NewReplacer("\\", "\\\\", "\n", "\\n", "\"", "\\\"")

func escapeLabel(v string) string { return labelReplacer.Replace(v) }

func writePrefix(b *strings.Builder, name string, labels []string) {
	b.WriteString(name)
	if len(labels) > 0 {
		b.WriteByte('{')
		for i, l := range labels {
			if i > 0 {
				b.WriteByte(',')
			}
			b.WriteString(l)
		}
		b.WriteByte('}')
	}
	b.WriteByte(' ')
}

func writeUint(b *strings.Builder, name string, labels []string, v uint64) {
	writePrefix(b, name, labels)
	b.WriteString(strconv.FormatUint(v, 10))
	b.WriteByte('\n')
}

func writeInt(b *strings.Builder, name string, labels []string, v int64) {
	writePrefix(b, name, labels)
	b.WriteString(strconv.FormatInt(v, 10))
	b.WriteByte('\n')
}

func writeFloat(b *strings.Builder, name string, labels []string, v float64) {
	writePrefix(b, name, labels)
	b.WriteString(strconv.FormatFloat(v, 'g', -1, 64))
	b.WriteByte('\n')
}
