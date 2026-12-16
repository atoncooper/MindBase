package identity

import (
	"context"
	"testing"
)

func TestIntoAuthMirrorsLegacyKeys(t *testing.T) {
	ctx := IntoAuth(context.Background(), Auth{
		Mode:         ModeService,
		UID:          42,
		CallerType:   "service",
		CallerName:   "app-ts",
		KeyID:        "mcpk_1",
		AllowedTools: []string{"list_notes"},
		Restricted:   true,
	})
	uid, ok := FromContext(ctx)
	if !ok || uid != 42 {
		t.Fatalf("uid = %d, ok=%v", uid, ok)
	}
	if mode := ModeFromContext(ctx); mode != ModeService {
		t.Fatalf("mode = %v", mode)
	}
	auth, ok := AuthFromContext(ctx)
	if !ok || auth.CallerName != "app-ts" || auth.KeyID != "mcpk_1" {
		t.Fatalf("auth = %+v, ok=%v", auth, ok)
	}
	if !ToolAllowed(ctx, "list_notes") {
		t.Fatal("allowed tool was rejected")
	}
	if ToolAllowed(ctx, "delete_board") {
		t.Fatal("tool outside the allowlist must be denied")
	}
	allowed, restricted := ToolAllowlist(ctx)
	if !restricted || len(allowed) != 1 || allowed[0] != "list_notes" {
		t.Fatalf("allowlist = %v restricted=%v", allowed, restricted)
	}
}

func TestUnrestrictedAndEmptyAllowlist(t *testing.T) {
	legacy := IntoContext(context.Background(), 7)
	if !ToolAllowed(legacy, "anything") {
		t.Fatal("legacy service context must stay unrestricted")
	}
	if _, restricted := ToolAllowlist(legacy); restricted {
		t.Fatal("legacy context must not be reported as restricted")
	}

	empty := IntoAuth(context.Background(), Auth{Mode: ModeBearer, UID: 9, Restricted: true, AllowedTools: nil})
	if ToolAllowed(empty, "list_notes") {
		t.Fatal("restricted empty allowlist must deny all tools")
	}
	if uid, ok := FromContext(empty); !ok || uid != 9 {
		t.Fatalf("bound uid must flow into legacy context: uid=%d ok=%v", uid, ok)
	}
	if mode := ModeFromContext(empty); mode != ModeBearer {
		t.Fatalf("mode = %v", mode)
	}
}
