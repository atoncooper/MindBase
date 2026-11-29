// Showcase CMS business rules: validation of the landing-page sections, the
// admin CRUD/reorder operations and the public read projection. The public
// projection deliberately drops ids, ordering, enabled flags and timestamps —
// only renderable content leaves the public endpoint.
package service

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"app-admin/internal/dto"
	"app-admin/internal/model"
	"app-admin/internal/repo"
)

const (
	maxShowcaseBullets    = 8
	maxShowcaseBulletRune = 200
)

// ValidationError is a 400-class business validation failure; the router
// returns Msg verbatim as the {"detail": ...} body.
type ValidationError struct{ Msg string }

func (e *ValidationError) Error() string { return e.Msg }

func showcaseInvalid(format string, args ...any) error {
	return &ValidationError{Msg: fmt.Sprintf(format, args...)}
}

// ShowcaseService owns the CMS rules.
type ShowcaseService struct {
	record AuditRecorder
}

// NewShowcaseService wires the production admin_audit recorder.
func NewShowcaseService() *ShowcaseService {
	return &ShowcaseService{record: repo.RecordAudit}
}

// NewShowcaseServiceWithAudit is the test seam.
func NewShowcaseServiceWithAudit(record AuditRecorder) *ShowcaseService {
	return &ShowcaseService{record: record}
}

// List returns the full catalog (admin view), sortOrder ASC, id ASC.
func (s *ShowcaseService) List() (*dto.ShowcaseList, error) {
	rows, err := repo.ListShowcaseItems()
	if err != nil {
		return nil, err
	}
	items := make([]dto.ShowcaseItem, 0, len(rows))
	for i := range rows {
		items = append(items, showcaseItem(&rows[i]))
	}
	return &dto.ShowcaseList{Items: items}, nil
}

// Public returns the ENABLED sections in display order (public projection).
func (s *ShowcaseService) Public() (*dto.ShowcasePublicList, error) {
	rows, err := repo.ListShowcaseItems()
	if err != nil {
		return nil, err
	}
	items := make([]dto.ShowcasePublicItem, 0, len(rows))
	for i := range rows {
		if !rows[i].Enabled {
			continue
		}
		items = append(items, dto.ShowcasePublicItem{
			Key:         rows[i].Key,
			Eyebrow:     rows[i].Eyebrow,
			Title:       rows[i].Title,
			Description: rows[i].Description,
			Bullets:     decodeBullets(rows[i].BulletsJSON),
			VisualKey:   rows[i].VisualKey,
			CTALabel:    rows[i].CTALabel,
			CTAHref:     rows[i].CTAHref,
			Tone:        rows[i].Tone,
			Flip:        rows[i].Flip,
		})
	}
	return &dto.ShowcasePublicList{Items: items}, nil
}

// Create inserts one section (admin). A missing/zero sortOrder appends the item
// to the end of the current catalog (the admin SPA omits it on create and lets
// the reorder endpoint own explicit positioning). Slug collisions answer 409.
func (s *ShowcaseService) Create(actor string, req dto.ShowcaseItemRequest) (*dto.ShowcaseItem, error) {
	if req.SortOrder == 0 {
		rows, err := repo.ListShowcaseItems()
		if err != nil {
			return nil, err
		}
		maxOrder := 0
		for i := range rows {
			if rows[i].SortOrder > maxOrder {
				maxOrder = rows[i].SortOrder
			}
		}
		req.SortOrder = maxOrder + 1
	}
	item, err := buildShowcaseItem(req, true, nil)
	if err != nil {
		return nil, err
	}
	if existing, err := repo.GetShowcaseItemByKey(item.Key); err != nil {
		return nil, err
	} else if existing != nil {
		return nil, repo.ErrShowcaseKeyExists
	}
	if err := repo.CreateShowcaseItem(item); err != nil {
		return nil, err
	}
	if err := s.audit(actor, "showcase_create", fmt.Sprintf("id=%d key=%s", item.ID, item.Key)); err != nil {
		return nil, err
	}
	created := showcaseItem(item)
	return &created, nil
}

// Update replaces one section (admin, full update; key immutable).
func (s *ShowcaseService) Update(actor string, id int64, req dto.ShowcaseItemRequest) (*dto.ShowcaseItem, error) {
	existing, err := repo.GetShowcaseItem(id)
	if err != nil {
		return nil, err
	}
	if existing == nil {
		return nil, repo.ErrShowcaseNotFound
	}
	if key := strings.TrimSpace(req.Key); key != "" && key != existing.Key {
		return nil, showcaseInvalid("key 创建后不可修改")
	}
	req.Key = existing.Key
	item, err := buildShowcaseItem(req, false, existing)
	if err != nil {
		return nil, err
	}
	item.ID = existing.ID
	if err := repo.UpdateShowcaseItem(item); err != nil {
		return nil, err
	}
	if err := s.audit(actor, "showcase_update", fmt.Sprintf("id=%d key=%s", item.ID, item.Key)); err != nil {
		return nil, err
	}
	updated := showcaseItem(item)
	return &updated, nil
}

// Delete removes one section (admin).
func (s *ShowcaseService) Delete(actor string, id int64) error {
	existing, err := repo.GetShowcaseItem(id)
	if err != nil {
		return err
	}
	if existing == nil {
		return repo.ErrShowcaseNotFound
	}
	if err := repo.DeleteShowcaseItem(id); err != nil {
		return err
	}
	return s.audit(actor, "showcase_delete", fmt.Sprintf("id=%d key=%s", id, existing.Key))
}

// Reorder rewrites sort_order from the given ids. The list must be EXACTLY the
// current id set (no missing/extra/duplicate entries) so a stale admin tab
// cannot silently drop or resurrect rows.
func (s *ShowcaseService) Reorder(actor string, ids []int64) error {
	rows, err := repo.ListShowcaseItems()
	if err != nil {
		return err
	}
	current := make(map[int64]bool, len(rows))
	for i := range rows {
		current[rows[i].ID] = true
	}
	if len(ids) != len(current) {
		return showcaseInvalid("ids 必须包含全部 %d 个展品", len(current))
	}
	seen := make(map[int64]bool, len(ids))
	for _, id := range ids {
		if id <= 0 || !current[id] || seen[id] {
			return showcaseInvalid("ids 必须与当前展品集合完全一致")
		}
		seen[id] = true
	}
	if err := repo.ReorderShowcaseItems(ids); err != nil {
		return err
	}
	detail := make([]string, 0, len(ids))
	for _, id := range ids {
		detail = append(detail, fmt.Sprintf("%d", id))
	}
	return s.audit(actor, "showcase_reorder", "ids="+strings.Join(detail, ","))
}

func (s *ShowcaseService) audit(actor, action, detail string) error {
	if s.record == nil {
		return errors.New("showcase audit recorder is not configured")
	}
	if err := s.record(actor, action, "showcase", "", detail); err != nil {
		return fmt.Errorf("audit %s: %w", action, err)
	}
	return nil
}

// buildShowcaseItem validates a request and converts it into a model row
// (canonical bullets JSON). existing is nil on create; on update it supplies the
// current enabled flag when the request omits it.
func buildShowcaseItem(req dto.ShowcaseItemRequest, create bool, existing *model.ShowcaseItem) (*model.ShowcaseItem, error) {
	key, err := validateShowcaseKey(req.Key)
	if err != nil {
		return nil, err
	}
	eyebrow, err := validateField("眉题", req.Eyebrow, 64)
	if err != nil {
		return nil, err
	}
	title := strings.TrimSpace(req.Title)
	if title == "" {
		return nil, showcaseInvalid("标题不能为空")
	}
	if utf8.RuneCountInString(title) > 255 {
		return nil, showcaseInvalid("标题不能超过 255 个字符")
	}
	description := strings.TrimSpace(req.Description)
	if utf8.RuneCountInString(description) > 1000 {
		return nil, showcaseInvalid("描述不能超过 1000 个字符")
	}
	bullets, err := normalizeBullets(req.Bullets)
	if err != nil {
		return nil, err
	}
	visualKey := strings.TrimSpace(req.VisualKey)
	if !containsString(model.ShowcaseVisualKeys, visualKey) {
		return nil, showcaseInvalid("visualKey 必须为 chat/pipeline/mindmap/quiz/cloud/graph 之一")
	}
	ctaLabel, err := validateField("按钮文案", req.CTALabel, 64)
	if err != nil {
		return nil, err
	}
	ctaHref := strings.TrimSpace(req.CTAHref)
	if ctaHref == "" || len(ctaHref) > 255 || !(strings.HasPrefix(ctaHref, "/") || strings.HasPrefix(ctaHref, "https://") || strings.HasPrefix(ctaHref, "http://")) {
		return nil, showcaseInvalid("CTA 链接必须是站内路径（以 / 开头）或 http(s) 地址")
	}
	tone := strings.ToLower(strings.TrimSpace(req.Tone))
	if tone == "" {
		tone = "light"
	}
	if !containsString(model.ShowcaseTones, tone) {
		return nil, showcaseInvalid("tone 必须为 light 或 gray")
	}
	if req.SortOrder < 0 {
		return nil, showcaseInvalid("sortOrder 不能为负数")
	}
	enabled := true
	if req.Enabled != nil {
		enabled = *req.Enabled
	} else if !create && existing != nil {
		enabled = existing.Enabled
	}
	bulletsJSON, err := json.Marshal(bullets)
	if err != nil {
		return nil, fmt.Errorf("encode bullets: %w", err)
	}
	return &model.ShowcaseItem{
		Key:         key,
		Eyebrow:     eyebrow,
		Title:       title,
		Description: description,
		BulletsJSON: string(bulletsJSON),
		VisualKey:   visualKey,
		CTALabel:    ctaLabel,
		CTAHref:     ctaHref,
		Tone:        tone,
		Flip:        req.Flip,
		SortOrder:   req.SortOrder,
		Enabled:     enabled,
	}, nil
}

func validateShowcaseKey(raw string) (string, error) {
	key := strings.TrimSpace(raw)
	if key == "" || len(key) > 64 {
		return "", showcaseInvalid("key 必须为 1-64 个字符的 slug")
	}
	prevDash := true
	for i := 0; i < len(key); i++ {
		ch := key[i]
		switch {
		case ch >= 'a' && ch <= 'z', ch >= '0' && ch <= '9':
			prevDash = false
		case ch == '-':
			if prevDash || i == len(key)-1 {
				return "", showcaseInvalid("key 只能包含小写字母、数字和单个连字符")
			}
			prevDash = true
		default:
			return "", showcaseInvalid("key 只能包含小写字母、数字和单个连字符")
		}
	}
	return key, nil
}

func normalizeBullets(raw []string) ([]string, error) {
	if len(raw) > maxShowcaseBullets {
		return nil, showcaseInvalid("bullets 最多 %d 条", maxShowcaseBullets)
	}
	bullets := make([]string, 0, len(raw))
	for _, bullet := range raw {
		value := strings.TrimSpace(bullet)
		if value == "" {
			return nil, showcaseInvalid("bullets 不能包含空字符串")
		}
		if utf8.RuneCountInString(value) > maxShowcaseBulletRune {
			return nil, showcaseInvalid("单条 bullets 不能超过 %d 个字符", maxShowcaseBulletRune)
		}
		bullets = append(bullets, value)
	}
	return bullets, nil
}

// decodeBullets is tolerant on read: a legacy / hand-edited value that is not a
// JSON array serialises as an empty list instead of breaking the public page.
func decodeBullets(raw string) []string {
	if strings.TrimSpace(raw) == "" {
		return []string{}
	}
	var bullets []string
	if err := json.Unmarshal([]byte(raw), &bullets); err != nil {
		return []string{}
	}
	if bullets == nil {
		return []string{}
	}
	return bullets
}

func showcaseItem(it *model.ShowcaseItem) dto.ShowcaseItem {
	return dto.ShowcaseItem{
		ID:          it.ID,
		Key:         it.Key,
		Eyebrow:     it.Eyebrow,
		Title:       it.Title,
		Description: it.Description,
		Bullets:     decodeBullets(it.BulletsJSON),
		VisualKey:   it.VisualKey,
		CTALabel:    it.CTALabel,
		CTAHref:     it.CTAHref,
		Tone:        it.Tone,
		Flip:        it.Flip,
		SortOrder:   it.SortOrder,
		Enabled:     it.Enabled,
		CreatedAt:   rfc3339(it.CreatedAt),
		UpdatedAt:   rfc3339(it.UpdatedAt),
	}
}

func containsString(values []string, want string) bool {
	for _, v := range values {
		if v == want {
			return true
		}
	}
	return false
}
