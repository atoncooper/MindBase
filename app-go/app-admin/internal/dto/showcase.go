package dto

// Showcase CMS wire contract. Admin endpoints expose full items (id / ordering /
// enabled / timestamps); the public endpoint deliberately exposes only the
// renderable, non-sensitive fields of ENABLED sections.

// ShowcaseItem is one full admin-side showcase section.
type ShowcaseItem struct {
	ID          int64    `json:"id"`
	Key         string   `json:"key"`
	Eyebrow     string   `json:"eyebrow"`
	Title       string   `json:"title"`
	Description string   `json:"description"`
	Bullets     []string `json:"bullets"`
	VisualKey   string   `json:"visualKey"`
	CTALabel    string   `json:"ctaLabel"`
	CTAHref     string   `json:"ctaHref"`
	Tone        string   `json:"tone"`
	Flip        bool     `json:"flip"`
	SortOrder   int      `json:"sortOrder"`
	Enabled     bool     `json:"enabled"`
	CreatedAt   string   `json:"createdAt"`
	UpdatedAt   string   `json:"updatedAt"`
}

// ShowcaseList is the admin GET /api/showcase body (sortOrder ASC, id ASC).
type ShowcaseList struct {
	Items []ShowcaseItem `json:"items"`
}

// ShowcasePublicItem is one public landing-page section (no ids / ordering /
// moderation metadata).
type ShowcasePublicItem struct {
	Key         string   `json:"key"`
	Eyebrow     string   `json:"eyebrow"`
	Title       string   `json:"title"`
	Description string   `json:"description"`
	Bullets     []string `json:"bullets"`
	VisualKey   string   `json:"visualKey"`
	CTALabel    string   `json:"ctaLabel"`
	CTAHref     string   `json:"ctaHref"`
	Tone        string   `json:"tone"`
	Flip        bool     `json:"flip"`
}

// ShowcasePublicList is the public GET /api/showcase/public body.
type ShowcasePublicList struct {
	Items []ShowcasePublicItem `json:"items"`
}

// ShowcaseItemRequest is the POST /api/showcase and PUT /api/showcase/:id body
// (full item; key is immutable after create).
type ShowcaseItemRequest struct {
	Key         string   `json:"key"`
	Eyebrow     string   `json:"eyebrow"`
	Title       string   `json:"title"`
	Description string   `json:"description"`
	Bullets     []string `json:"bullets"`
	VisualKey   string   `json:"visualKey"`
	CTALabel    string   `json:"ctaLabel"`
	CTAHref     string   `json:"ctaHref"`
	Tone        string   `json:"tone"`
	Flip        bool     `json:"flip"`
	SortOrder   int      `json:"sortOrder"`
	Enabled     *bool    `json:"enabled"`
}

// ShowcaseReorderRequest is the POST /api/showcase/reorder body.
type ShowcaseReorderRequest struct {
	IDs []int64 `json:"ids"`
}
