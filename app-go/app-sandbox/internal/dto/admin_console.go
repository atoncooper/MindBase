package dto

import (
	"time"

	"app-sandbox/internal/service"
)

// Admin ops terminal wire contract (app-go/app-sandbox/README.md). snake_case on
// purpose: app-admin proxies these payloads verbatim and frontend-admin reads
// them directly. Fields may be added but never renamed or removed.

// ConsoleTargetView is one connectable sandbox of GET /internal/admin/console/targets.
type ConsoleTargetView struct {
	LeaseID    string    `json:"lease_id"`
	UID        int64     `json:"uid"`
	ProjectID  string    `json:"project_id"`
	Purpose    string    `json:"purpose"`
	State      string    `json:"state"`
	RuntimeID  string    `json:"runtime_id"`
	CreatedAt  time.Time `json:"created_at"`
	ExpiresAt  time.Time `json:"expires_at"`
	LastUsedAt time.Time `json:"last_used_at"`
}

// ConsoleTargetsView is the GET response envelope (items is always an array).
type ConsoleTargetsView struct {
	Items []ConsoleTargetView `json:"items"`
}

// ConsoleExecRequest is the POST /internal/admin/console/exec body. timeout
// seconds is optional: 0/absent falls back to 15 (upstream validates 1..30).
type ConsoleExecRequest struct {
	LeaseID string `json:"lease_id"`
	Command string `json:"command"`
	// Cwd is the terminal's virtual current directory (absolute; default
	// /workspace). The control plane cd's there before running the command.
	Cwd            string `json:"cwd"`
	TimeoutSeconds int    `json:"timeout_seconds"`
}

// ConsoleExecView is the POST response: the captured streams (each capped to
// 64 KiB, Truncated reports a cut) plus exit/timeout/duration metadata.
type ConsoleExecView struct {
	LeaseID    string `json:"lease_id"`
	RuntimeID  string `json:"runtime_id"`
	Command    string `json:"command"`
	Cwd        string `json:"cwd"`
	Stdout     string `json:"stdout"`
	Stderr     string `json:"stderr"`
	ExitCode   int    `json:"exit_code"`
	Incomplete bool   `json:"incomplete"`
	TimedOut   bool   `json:"timed_out"`
	DurationMS int64  `json:"duration_ms"`
	Truncated  bool   `json:"truncated"`
}

// NewConsoleTargetsView maps the connectable lease rows.
func NewConsoleTargetsView(targets []service.ConsoleTarget) ConsoleTargetsView {
	items := make([]ConsoleTargetView, 0, len(targets))
	for _, t := range targets {
		items = append(items, ConsoleTargetView{
			LeaseID:    t.LeaseID,
			UID:        t.UID,
			ProjectID:  t.ProjectID,
			Purpose:    t.Purpose,
			State:      t.State,
			RuntimeID:  t.RuntimeID,
			CreatedAt:  t.CreatedAt,
			ExpiresAt:  t.ExpiresAt,
			LastUsedAt: t.LastUsedAt,
		})
	}
	return ConsoleTargetsView{Items: items}
}

// NewConsoleExecView maps one console execution result.
func NewConsoleExecView(result *service.ConsoleExecResult) ConsoleExecView {
	return ConsoleExecView{
		LeaseID:    result.LeaseID,
		RuntimeID:  result.RuntimeID,
		Command:    result.Command,
		Cwd:        result.Cwd,
		Stdout:     result.Stdout,
		Stderr:     result.Stderr,
		ExitCode:   result.ExitCode,
		Incomplete: result.Incomplete,
		TimedOut:   result.TimedOut,
		DurationMS: result.DurationMS,
		Truncated:  result.Truncated,
	}
}
