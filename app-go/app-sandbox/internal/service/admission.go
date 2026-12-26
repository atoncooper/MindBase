package service

import (
	"app-sandbox/internal/config"
	"app-sandbox/internal/infra/metrics"
	"app-sandbox/internal/service/admission"
)

// Admission controls execution capacity and queueing.
type Admission = admission.Admission

// NewAdmission builds the execution admission controller.
func NewAdmission(cfg *config.Config, m *metrics.Metrics) *Admission {
	if m == nil {
		return admission.NewAdmission(cfg, nil)
	}
	return admission.NewAdmission(cfg, m)
}
