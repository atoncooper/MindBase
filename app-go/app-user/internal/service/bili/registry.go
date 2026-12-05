// FlowRegistry — in-process cancellation seam for long-running build/ASR
// flows. async_tasks is the durable state machine; this registry only tracks
// the context.CancelFunc of the goroutine currently executing a task so the
// HTTP cancel endpoint can interrupt it immediately.
//
// It is intentionally tiny and non-durable: after a restart no flow is running,
// so the janitor (see janitor.go) is the recovery path for the DB rows.
package service

import (
	"context"
	"sync"
)

// FlowRegistry maps task_id -> cancel handle for running flows.
type FlowRegistry struct {
	base  context.Context
	mu    sync.Mutex
	flows map[string]*flowHandle
}

type flowHandle struct {
	cancel context.CancelFunc
}

// NewFlowRegistry creates a registry whose flows are cancelled when base is
// cancelled (the server's background context on shutdown). A nil base falls
// back to context.Background().
func NewFlowRegistry(base context.Context) *FlowRegistry {
	if base == nil {
		base = context.Background()
	}
	return &FlowRegistry{base: base, flows: make(map[string]*flowHandle)}
}

// Begin creates the cancellable context for one task flow. If another flow is
// already registered for the same task id it is cancelled first (a superseding
// flow must not leave two goroutines writing the same row). The returned done
// func removes the registration and releases the context; callers must defer it.
func (r *FlowRegistry) Begin(taskID string) (context.Context, func()) {
	ctx, cancel := context.WithCancel(r.base)
	handle := &flowHandle{cancel: cancel}

	r.mu.Lock()
	if old := r.flows[taskID]; old != nil {
		old.cancel()
	}
	r.flows[taskID] = handle
	r.mu.Unlock()

	var once sync.Once
	done := func() {
		once.Do(func() {
			r.mu.Lock()
			if r.flows[taskID] == handle {
				delete(r.flows, taskID)
			}
			r.mu.Unlock()
			cancel()
		})
	}
	return ctx, done
}

// Cancel interrupts the running flow for taskID (if any) and reports whether a
// flow was actually present in this process. A task killed while no flow runs
// (e.g. after a restart) is handled by the DB state transition in the caller.
func (r *FlowRegistry) Cancel(taskID string) bool {
	r.mu.Lock()
	handle := r.flows[taskID]
	if handle != nil {
		delete(r.flows, taskID)
	}
	r.mu.Unlock()
	if handle == nil {
		return false
	}
	handle.cancel()
	return true
}

// Running reports whether a flow is registered for taskID (tests/observability).
func (r *FlowRegistry) Running(taskID string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.flows[taskID] != nil
}
