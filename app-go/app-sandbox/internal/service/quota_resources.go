package service

// Admin-owned per-tier resource quotas (V14). app-sandbox fetches the shared
// app-pay catalog and applies cloud/sandbox limits at runtime; YAML values
// stay as bootstrap fallbacks while no catalog snapshot exists.

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"
)

const quotaCatalogFailureTTL = 10 * time.Second

type tierResourceQuota struct {
	Tier                      string `json:"tier"`
	CloudStorageBytes         int64  `json:"cloudStorageBytes"`
	SandboxAcademicRun        int64  `json:"sandboxAcademicRun"`
	SandboxConcurrent         int64  `json:"sandboxConcurrent"`
	SandboxCpuSeconds         int64  `json:"sandboxCpuSeconds"`
	SandboxArtifactBytes      int64  `json:"sandboxArtifactBytes"`
	SandboxWorkspaceBytes     int64  `json:"sandboxWorkspaceBytes"`
	SandboxArtifactQuotaBytes int64  `json:"sandboxArtifactQuotaBytes"`
	SandboxArtifactTtlSeconds int64  `json:"sandboxArtifactTtlSeconds"`
}

type quotaCatalogView struct {
	Resources []tierResourceQuota `json:"resources"`
}

// resourceForTier returns the current admin catalog row, if any.
func (s *QuotaService) resourceForTier(tier Tier) (tierResourceQuota, bool) {
	key := Tier(strings.ToLower(strings.TrimSpace(string(tier))))
	s.catalogMu.RLock()
	defer s.catalogMu.RUnlock()
	if s.catalogResources == nil {
		return tierResourceQuota{}, false
	}
	row, ok := s.catalogResources[key]
	return row, ok
}

// WorkspaceQuotaBytes is the standing workspace quota for a tier (0 = unlimited).
func (s *QuotaService) WorkspaceQuotaBytes(tier string) int64 {
	if row, ok := s.resourceForTier(Tier(tier)); ok {
		return row.SandboxWorkspaceBytes
	}
	return s.cfg.WorkspaceQuotaBytes(tier)
}

// ArtifactQuotaBytes is the standing artifact quota for a tier (0 = unlimited).
func (s *QuotaService) ArtifactQuotaBytes(tier string) int64 {
	if row, ok := s.resourceForTier(Tier(tier)); ok {
		return row.SandboxArtifactQuotaBytes
	}
	return s.cfg.ArtifactQuotaBytes(tier)
}

// ArtifactTTL is the row lifetime for a tier (0 = never expires).
func (s *QuotaService) ArtifactTTL(tier string) time.Duration {
	if row, ok := s.resourceForTier(Tier(tier)); ok {
		return time.Duration(row.SandboxArtifactTtlSeconds) * time.Second
	}
	return s.cfg.ArtifactTTL(tier)
}

// RefreshQuotaCatalog forces the lazy catalog refresh check (used by admin
// overviews that read limits without resolving a membership tier first).
func (s *QuotaService) RefreshQuotaCatalog(ctx context.Context) {
	s.refreshQuotaCatalog(ctx)
}

func (s *QuotaService) refreshQuotaCatalog(ctx context.Context) {
	if strings.TrimSpace(s.cfg.Quota.AppPay.BaseURL) == "" {
		return
	}
	now := s.now()
	s.catalogMu.RLock()
	hasData := len(s.catalogResources) > 0
	stale := now.After(s.catalogExpires) && now.After(s.catalogFailureUntil)
	s.catalogMu.RUnlock()
	if !hasData {
		s.fetchQuotaCatalog(ctx)
		return
	}
	if stale {
		s.fetchQuotaCatalogAsync()
	}
}

func (s *QuotaService) fetchQuotaCatalog(ctx context.Context) {
	s.catalogFetchMu.Lock()
	defer s.catalogFetchMu.Unlock()
	if s.catalogFresh() {
		return
	}
	s.doFetchQuotaCatalog(ctx)
}

func (s *QuotaService) fetchQuotaCatalogAsync() {
	if !s.catalogFetchMu.TryLock() {
		return
	}
	go func() {
		defer s.catalogFetchMu.Unlock()
		if s.catalogFresh() {
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		s.doFetchQuotaCatalog(ctx)
	}()
}

func (s *QuotaService) catalogFresh() bool {
	now := s.now()
	s.catalogMu.RLock()
	defer s.catalogMu.RUnlock()
	return now.Before(s.catalogExpires) || now.Before(s.catalogFailureUntil)
}

func (s *QuotaService) failQuotaCatalog(reason string, err error) {
	s.catalogMu.Lock()
	s.catalogFailureUntil = s.now().Add(quotaCatalogFailureTTL)
	s.catalogMu.Unlock()
	if err != nil {
		slog.Warn("[QUOTA] resource catalog refresh failed, using fallback/last known", "reason", reason, "err", err)
		return
	}
	slog.Warn("[QUOTA] resource catalog refresh failed, using fallback/last known", "reason", reason)
}

func (s *QuotaService) doFetchQuotaCatalog(ctx context.Context) {
	base := strings.TrimRight(s.cfg.Quota.AppPay.BaseURL, "/")
	if base == "" {
		s.failQuotaCatalog("base url empty", nil)
		return
	}
	fetchCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(fetchCtx, http.MethodGet, base+"/quota-catalog", nil)
	if err != nil {
		s.failQuotaCatalog("build request", err)
		return
	}
	if key := strings.TrimSpace(s.cfg.Quota.AppPay.APIKey); key != "" {
		req.Header.Set("apikey", key)
	}
	resp, err := s.http.Do(req)
	if err != nil {
		s.failQuotaCatalog("http", err)
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		s.failQuotaCatalog("status "+strconv.Itoa(resp.StatusCode), nil)
		return
	}
	var view quotaCatalogView
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&view); err != nil {
		s.failQuotaCatalog("decode", err)
		return
	}
	resources := make(map[Tier]tierResourceQuota, len(view.Resources))
	for _, row := range view.Resources {
		tier := Tier(strings.ToLower(strings.TrimSpace(row.Tier)))
		if tier == "" {
			continue
		}
		resources[tier] = row
	}
	for _, tier := range []Tier{TierFree, TierVIP, TierSVIP, TierPROMAX} {
		if _, ok := resources[tier]; !ok {
			s.failQuotaCatalog("missing tier "+string(tier), nil)
			return
		}
	}
	ttl := time.Duration(s.cfg.Quota.AppPay.CacheTTLMS) * time.Millisecond
	if ttl <= 0 {
		ttl = 60 * time.Second
	}
	s.catalogMu.Lock()
	s.catalogResources = resources
	s.catalogExpires = s.now().Add(ttl)
	s.catalogFailureUntil = time.Time{}
	s.catalogMu.Unlock()
}
