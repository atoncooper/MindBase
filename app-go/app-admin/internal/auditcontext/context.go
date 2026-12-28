// Package auditcontext carries trusted request metadata across application layers.
package auditcontext

import "context"

type clientIPKey struct{}

// WithClientIP attaches the address resolved by the HTTP trust boundary.
func WithClientIP(ctx context.Context, ip string) context.Context {
	return context.WithValue(ctx, clientIPKey{}, ip)
}

// ClientIP returns an empty string for work without an associated request.
func ClientIP(ctx context.Context) string {
	ip, _ := ctx.Value(clientIPKey{}).(string)
	return ip
}
