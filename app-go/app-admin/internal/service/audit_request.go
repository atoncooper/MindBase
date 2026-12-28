package service

import (
	"context"

	"app-admin/internal/auditcontext"
)

// Request-scoped copies carry audit metadata without mutating shared services.
func (s *SandboxService) WithAuditContext(ctx context.Context) *SandboxService {
	return s.WithAuditIP(auditcontext.ClientIP(ctx))
}
func (s *ConsoleUserService) WithAuditContext(ctx context.Context) *ConsoleUserService {
	return s.WithAuditIP(auditcontext.ClientIP(ctx))
}
func (s *McpKeyService) WithAuditContext(ctx context.Context) *McpKeyService {
	return s.WithAuditIP(auditcontext.ClientIP(ctx))
}
func (s *PayGrantService) WithAuditContext(ctx context.Context) *PayGrantService {
	return s.WithAuditIP(auditcontext.ClientIP(ctx))
}
func (s *ShareService) WithAuditContext(ctx context.Context) *ShareService {
	return s.WithAuditIP(auditcontext.ClientIP(ctx))
}
func (s *PayProductService) WithAuditContext(ctx context.Context) *PayProductService {
	return s.WithAuditIP(auditcontext.ClientIP(ctx))
}
func (s *PayAiQuotaService) WithAuditContext(ctx context.Context) *PayAiQuotaService {
	return s.WithAuditIP(auditcontext.ClientIP(ctx))
}
