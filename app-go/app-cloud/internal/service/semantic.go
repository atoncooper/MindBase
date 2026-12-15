package service

// Semantic read path over the drive's document vectors: folder-scoped semantic
// search and "similar files".
//
// Chunking, embedding and vector search belong to the app-ts AI core; this
// package owns only the drive-specific parts:
//
//   - folder scope: resolve the authenticated uid's folder subtree to the set
//     of active upload_uuids (pushed to app-ts when small, applied after a
//     wider over-fetch when huge);
//   - aggregation: group chunk hits per upload_uuid (best score wins, distinct
//     snippets capped) and hydrate cloud_files metadata for the owner;
//   - availability: when the AI-core client is not wired or app-ts is
//     unreachable the call reports ErrSemanticUnavailable (router → 503).
//     File-name search keeps working independently.
//
// Identity is always the authenticated uid — app-ts filters server-side and
// every hydrated file is re-checked for ownership here.

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"

	"app-cloud/internal/clients/appts"
	"app-cloud/internal/model"
	"app-cloud/internal/repo"
	"app-cloud/internal/utils"

	"gorm.io/gorm"
)

// ErrSemanticUnavailable — the app-ts AI core is not configured or unreachable.
var ErrSemanticUnavailable = errors.New("语义检索暂不可用")

const (
	semanticMaxSnippets = 3
	// semanticSnippetRunes is the per-snippet preview budget. A result carries a
	// few snippets per file instead of the full chunk, so 500 runes keeps a
	// paragraph of file-level context without inflating the search payload.
	semanticSnippetRunes    = 500
	semanticOverfetchFactor = 4
	semanticMinFetch        = 20
	semanticMaxFetch        = 100
	semanticQueryMaxRunes   = 2000
	// semanticFilterInListMax caps how many upload_uuids are pushed into the
	// app-ts search request; beyond it the allowed set is applied after the
	// search with a wider over-fetch (a huge in-list is worse than filtering
	// the aggregated answer here).
	semanticFilterInListMax     = 200
	semanticWideOverfetchFactor = 10
	semanticWideMaxFetch        = 400
)

// SemanticResult — one ranked drive file. Chunk hits are aggregated per
// upload_uuid: best score wins, snippets keep the strongest distinct chunks.
type SemanticResult struct {
	UploadUUID   string
	OriginalName string
	Title        string
	MimeType     string
	FileSize     int64
	Score        float64
	Snippets     []string
}

// SearchClient is the vector-read port (implemented by *appts.Client): return
// the strongest chunks of one uid, optionally restricted to a set of
// upload_uuids and/or excluding one file. The uid filter is app-ts's job; this
// package never sends caller-controlled identity.
type SearchClient interface {
	Search(ctx context.Context, uid int64, query string, limit int,
		uploadUUIDs []string, excludeUploadUUID string) ([]appts.ChunkHit, error)
}

// SemanticFileReader — owner-scoped file reads used to scope and hydrate hits.
type SemanticFileReader interface {
	GetByUUID(db *gorm.DB, uploadUUID string, uid int64) (*model.CloudFile, error)
	ListByUUIDs(db *gorm.DB, uid int64, uploadUUIDs []string) ([]model.CloudFile, error)
	ListActiveByFolderIDs(db *gorm.DB, uid int64, folderIDs []int64) ([]model.CloudFile, error)
}

// FolderTreeReader — recursive folder subtree ids (repo.FolderRepo).
type FolderTreeReader interface {
	SubtreeIDs(db *gorm.DB, id int64, uid int64, includeChildren bool) ([]int64, error)
}

// SearchService answers semantic search and similar-file queries for one uid.
type SearchService struct {
	db        *gorm.DB
	files     SemanticFileReader
	folders   FolderTreeReader
	summaries *SummaryService
	index     SearchClient
}

// NewSearchService wires the production ports. A nil index disables the
// service (calls answer ErrSemanticUnavailable).
func NewSearchService(db *gorm.DB, index SearchClient, summaries *SummaryService) *SearchService {
	return NewSearchServiceWithPorts(db, repo.NewFileRepo(), repo.NewFolderRepo(),
		summaries, index)
}

// NewSearchServiceWithPorts builds the service over explicit ports; tests use
// it to substitute the AI-core client and file/folder readers.
func NewSearchServiceWithPorts(db *gorm.DB, files SemanticFileReader, folders FolderTreeReader,
	summaries *SummaryService, index SearchClient) *SearchService {
	return &SearchService{db: db, files: files, folders: folders,
		summaries: summaries, index: index}
}

// available reports whether the semantic path can run at all.
func (s *SearchService) available() bool {
	return s != nil && s.index != nil
}

// SearchSemantic ranks the user's files for a free-text query, optionally
// restricted to a folder subtree.
func (s *SearchService) SearchSemantic(ctx context.Context, uid int64, q string,
	folderID *int64, limit int) ([]SemanticResult, error) {
	q = strings.TrimSpace(q)
	if q == "" {
		return nil, nil
	}
	if !s.available() {
		return nil, ErrSemanticUnavailable
	}
	if limit <= 0 {
		limit = 10
	}
	allowed, err := s.allowedSet(uid, folderID)
	if err != nil {
		return nil, err
	}
	if folderID != nil && allowed != nil && len(allowed) == 0 {
		// The folder (or its subtree) holds no active files — nothing to
		// search, and running a widened query would surface unrelated files.
		return nil, nil
	}
	fetch := s.fetchLimit(limit)
	var uploadUUIDs []string
	if allowed != nil {
		if len(allowed) <= semanticFilterInListMax {
			// Small folder scope: let app-ts restrict the vector search so
			// folder-outside chunks cannot occupy the top-N.
			uploadUUIDs = uploadUUIDList(allowed)
		} else {
			// Huge folder scope: asking app-ts to filter thousands of uuids is
			// worse than filtering after the fact, so over-fetch instead.
			fetch = s.wideFetchLimit(limit)
		}
	}
	hits, err := s.index.Search(ctx, uid,
		utils.TruncateRunes(q, semanticQueryMaxRunes), fetch, uploadUUIDs, "")
	if err != nil {
		return nil, fmt.Errorf("%w: search: %v", ErrSemanticUnavailable, err)
	}
	return s.collect(uid, hits, limit, nil, allowed)
}

// Similar returns the user's files whose content is closest to one file,
// excluding the file itself. The probe text uses the file's summary overview
// plus its display title, falling back to the file name when no summary exists.
func (s *SearchService) Similar(ctx context.Context, uid int64, uploadUUID string,
	limit int) ([]SemanticResult, error) {
	if !s.available() {
		return nil, ErrSemanticUnavailable
	}
	if limit <= 0 {
		limit = 5
	}
	f, err := s.files.GetByUUID(s.db, uploadUUID, uid)
	if err != nil {
		return nil, err
	}
	if f == nil {
		return nil, ErrNotFound
	}
	query := s.similarQueryText(ctx, uid, f)
	hits, err := s.index.Search(ctx, uid,
		utils.TruncateRunes(query, semanticQueryMaxRunes), s.fetchLimit(limit), nil, uploadUUID)
	if err != nil {
		return nil, fmt.Errorf("%w: search: %v", ErrSemanticUnavailable, err)
	}
	return s.collect(uid, hits, limit, map[string]bool{uploadUUID: true}, nil)
}

// similarQueryText builds the probe text: title (+ summary overview when the
// file has one). Summary reads are best-effort — a missing Mongo store simply
// degrades to the title.
func (s *SearchService) similarQueryText(ctx context.Context, uid int64, f *model.CloudFile) string {
	title := strings.TrimSpace(f.OriginalName)
	if f.Title != nil && strings.TrimSpace(*f.Title) != "" {
		title = strings.TrimSpace(*f.Title)
	}
	if s.summaries != nil {
		if view, err := s.summaries.Get(ctx, uid, f.UploadUUID); err == nil &&
			view.Available && view.Summary != nil {
			if overview := strings.TrimSpace(view.Summary.Overview); overview != "" {
				return title + "\n" + overview
			}
		}
	}
	return title
}

// allowedSet returns the set of upload_uuids inside a folder subtree, or nil
// when no folder scope is requested.
func (s *SearchService) allowedSet(uid int64, folderID *int64) (map[string]bool, error) {
	if folderID == nil {
		return nil, nil
	}
	ids, err := s.folders.SubtreeIDs(s.db, *folderID, uid, true)
	if err != nil {
		return nil, err
	}
	if len(ids) == 0 {
		return map[string]bool{}, nil
	}
	rows, err := s.files.ListActiveByFolderIDs(s.db, uid, ids)
	if err != nil {
		return nil, err
	}
	allowed := make(map[string]bool, len(rows))
	for i := range rows {
		allowed[rows[i].UploadUUID] = true
	}
	return allowed, nil
}

// fetchLimit over-fetches chunks so per-file aggregation and folder filtering
// still yield the requested number of distinct files.
func (s *SearchService) fetchLimit(limit int) int {
	n := limit * semanticOverfetchFactor
	if n < semanticMinFetch {
		n = semanticMinFetch
	}
	if n > semanticMaxFetch {
		n = semanticMaxFetch
	}
	return n
}

// wideFetchLimit over-fetches harder when a large folder scope can only be
// applied after the search (folder-outside chunks are discarded by collect, so
// the raw hit budget must cover them).
func (s *SearchService) wideFetchLimit(limit int) int {
	n := limit * semanticWideOverfetchFactor
	if n < semanticMinFetch {
		n = semanticMinFetch
	}
	if n > semanticWideMaxFetch {
		n = semanticWideMaxFetch
	}
	return n
}

// uploadUUIDList returns the folder-scope allow list as a sorted slice.
// Sorting keeps the outgoing app-ts request deterministic (logs and tests can
// compare it exactly).
func uploadUUIDList(allowed map[string]bool) []string {
	uuids := make([]string, 0, len(allowed))
	for uuid := range allowed {
		uuids = append(uuids, uuid)
	}
	sort.Strings(uuids)
	return uuids
}

// collect aggregates chunk hits into per-file results, hydrates cloud_files
// metadata for the owner and keeps only files that still exist.
func (s *SearchService) collect(uid int64, hits []appts.ChunkHit, limit int,
	exclude map[string]bool, allowed map[string]bool) ([]SemanticResult, error) {
	type aggregate struct {
		score    float64
		snippets []string
	}
	aggregated := make(map[string]*aggregate)
	order := make([]string, 0, len(hits))
	for _, hit := range hits {
		uuid := strings.TrimSpace(hit.UploadUUID)
		if uuid == "" || exclude[uuid] {
			continue
		}
		if allowed != nil && !allowed[uuid] {
			continue
		}
		score := hitScore(hit)
		agg := aggregated[uuid]
		if agg == nil {
			agg = &aggregate{score: score}
			aggregated[uuid] = agg
			order = append(order, uuid)
		} else if score > agg.score {
			agg.score = score
		}
		if len(agg.snippets) >= semanticMaxSnippets {
			continue
		}
		snippet := utils.TruncateRunes(strings.TrimSpace(hit.Text), semanticSnippetRunes)
		if snippet == "" || containsString(agg.snippets, snippet) {
			continue
		}
		agg.snippets = append(agg.snippets, snippet)
	}
	if len(order) == 0 {
		return []SemanticResult{}, nil
	}
	rows, err := s.files.ListByUUIDs(s.db, uid, order)
	if err != nil {
		return nil, err
	}
	meta := make(map[string]*model.CloudFile, len(rows))
	for i := range rows {
		meta[rows[i].UploadUUID] = &rows[i]
	}
	results := make([]SemanticResult, 0, len(order))
	for _, uuid := range order {
		f := meta[uuid]
		agg := aggregated[uuid]
		if f == nil || agg == nil {
			continue // deleted / not owned — never surface it
		}
		title := ""
		if f.Title != nil {
			title = strings.TrimSpace(*f.Title)
		}
		snippets := agg.snippets
		if snippets == nil {
			snippets = []string{}
		}
		results = append(results, SemanticResult{
			UploadUUID:   f.UploadUUID,
			OriginalName: f.OriginalName,
			Title:        title,
			MimeType:     f.MimeType,
			FileSize:     f.FileSize,
			Score:        agg.score,
			Snippets:     snippets,
		})
	}
	sort.SliceStable(results, func(i, j int) bool { return results[i].Score > results[j].Score })
	if len(results) > limit {
		results = results[:limit]
	}
	return results, nil
}

// hitScore picks the ranking score: the rerank score when the AI core reranked
// the hits (it is the final ordering signal), otherwise the raw vector score.
func hitScore(hit appts.ChunkHit) float64 {
	if hit.RerankScore > 0 {
		return hit.RerankScore
	}
	return hit.Score
}

func containsString(list []string, want string) bool {
	for _, v := range list {
		if v == want {
			return true
		}
	}
	return false
}
