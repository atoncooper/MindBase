package tests

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"

	"app-cloud/internal/clients/appts"
	"app-cloud/internal/infra/mongostore"
	"app-cloud/internal/model"
	"app-cloud/internal/service"
)

func semanticCatalog() *fakeFileCatalog {
	u1 := cloudFile("u1", 42)
	u1.Title = strPtr("文档一")
	u2 := cloudFile("u2", 42)
	u2.Title = strPtr("文档二")
	return &fakeFileCatalog{files: map[string]*model.CloudFile{"u1": u1, "u2": u2}}
}

func TestSearchSemanticAggregatesByFile(t *testing.T) {
	index := &fakeSearchClient{hits: []appts.ChunkHit{
		{UploadUUID: "u1", ChunkID: "c1", Text: "片段A", Score: 0.92},
		{UploadUUID: "u1", ChunkID: "c2", Text: "片段B", Score: 0.81},
		{UploadUUID: "u1", ChunkID: "c3", Text: "片段A", Score: 0.70},
		{UploadUUID: "u2", ChunkID: "c4", Text: "片段C", Score: 0.60, RerankScore: 0.93},
		{UploadUUID: "ghost", ChunkID: "c5", Text: "已删除文件的片段", Score: 0.99},
	}}
	svc := service.NewSearchServiceWithPorts(nil, semanticCatalog(), &fakeFolderTree{}, nil, index)

	results, err := svc.SearchSemantic(context.Background(), 42, "  检索词  ", nil, 10)
	if err != nil {
		t.Fatalf("search: %v", err)
	}
	if len(results) != 2 {
		t.Fatalf("results = %d, want 2 owned files (unknown uuid dropped)", len(results))
	}
	// The rerank score is the AI core's final ordering signal, so u2's 0.93
	// beats u1's raw 0.92 vector score.
	if results[0].UploadUUID != "u2" || results[0].Score != 0.93 {
		t.Fatalf("rerank score must drive ranking: %+v", results[0])
	}
	if results[1].UploadUUID != "u1" || results[1].Score != 0.92 {
		t.Fatalf("raw score ranking wrong: %+v", results[1])
	}
	if len(results[1].Snippets) != 2 {
		t.Fatalf("snippets must dedupe and cap: %+v", results[1].Snippets)
	}
	if results[1].Title != "文档一" || results[1].OriginalName != "u1.pdf" || results[1].FileSize != 100 {
		t.Fatalf("metadata hydration wrong: %+v", results[1])
	}
	// The AI core is always asked for the authenticated uid only (identity and
	// filtering are server-side), with the trimmed query and aggregation
	// headroom over the requested limit.
	if index.gotUID != 42 {
		t.Fatalf("search uid = %d, want the authenticated uid", index.gotUID)
	}
	if index.gotQuery != "检索词" {
		t.Fatalf("query = %q, want the trimmed query", index.gotQuery)
	}
	if index.gotLimit < 20 {
		t.Fatalf("over-fetch limit = %d, want aggregation headroom", index.gotLimit)
	}
	if index.gotUUIDs != nil || index.gotExclude != "" {
		t.Fatalf("unscoped search must not send a scope: uuids=%v exclude=%q",
			index.gotUUIDs, index.gotExclude)
	}
}

// Snippets are a preview of the chunk, not the whole chunk: 500 runes keep the
// file-level context that the semantic search result is meant to show, while a
// short chunk is returned untouched.
func TestSearchSemanticSnippetDepth(t *testing.T) {
	longText := strings.Repeat("片", 600)
	index := &fakeSearchClient{hits: []appts.ChunkHit{
		{UploadUUID: "u1", ChunkID: "c1", Text: longText, Score: 0.9},
		{UploadUUID: "u1", ChunkID: "c2", Text: "短片段", Score: 0.8},
	}}
	svc := service.NewSearchServiceWithPorts(nil, semanticCatalog(), &fakeFolderTree{}, nil, index)

	results, err := svc.SearchSemantic(context.Background(), 42, "q", nil, 10)
	if err != nil {
		t.Fatalf("search: %v", err)
	}
	if len(results) != 1 {
		t.Fatalf("results = %d, want 1", len(results))
	}
	if got := len([]rune(results[0].Snippets[0])); got != 500 {
		t.Fatalf("long snippet runes = %d, want 500", got)
	}
	if results[0].Snippets[1] != "短片段" {
		t.Fatalf("short snippet = %q, want the original text", results[0].Snippets[1])
	}
}

func TestSearchSemanticRespectsLimit(t *testing.T) {
	hits := []appts.ChunkHit{
		{UploadUUID: "u1", Text: "a", Score: 0.9},
		{UploadUUID: "u2", Text: "b", Score: 0.8},
	}
	svc := service.NewSearchServiceWithPorts(nil, semanticCatalog(), &fakeFolderTree{}, nil,
		&fakeSearchClient{hits: hits})
	results, err := svc.SearchSemantic(context.Background(), 42, "q", nil, 1)
	if err != nil {
		t.Fatalf("search: %v", err)
	}
	if len(results) != 1 || results[0].UploadUUID != "u1" {
		t.Fatalf("limit not applied: %+v", results)
	}
}

// A small folder scope is pushed to app-ts as the upload_uuids allow list so
// files outside the folder cannot fill the top-N and produce a false-empty
// result. With the default limit 10 the fetch budget is 10 x 4.
func TestSearchSemanticFolderScopeSmallSetPushesUUIDs(t *testing.T) {
	u1 := cloudFile("u1", 42)
	u1.FolderID = int64Ptr(5)
	u2 := cloudFile("u2", 42)
	u2.FolderID = int64Ptr(5)
	outside := cloudFile("outside", 42)
	outside.FolderID = int64Ptr(9)
	catalog := &fakeFileCatalog{
		files:       map[string]*model.CloudFile{"u1": u1, "u2": u2, "outside": outside},
		folderFiles: []model.CloudFile{*u1, *u2},
	}
	// "outside" is returned anyway (a misbehaving/loose AI core): app-cloud
	// must still drop it when aggregating the scoped answer.
	index := &fakeSearchClient{hits: []appts.ChunkHit{
		{UploadUUID: "u1", Text: "文件夹内命中", Score: 0.8},
		{UploadUUID: "outside", Text: "文件夹外命中", Score: 0.95},
	}}
	folderID := int64(5)
	svc := service.NewSearchServiceWithPorts(nil, catalog, &fakeFolderTree{ids: []int64{5}}, nil, index)

	results, err := svc.SearchSemantic(context.Background(), 42, "关键词", &folderID, 10)
	if err != nil {
		t.Fatalf("search: %v", err)
	}
	if len(results) != 1 || results[0].UploadUUID != "u1" {
		t.Fatalf("folder-scope hit lost or outside leaked: %+v", results)
	}
	if len(index.gotUUIDs) != 2 || index.gotUUIDs[0] != "u1" || index.gotUUIDs[1] != "u2" {
		t.Fatalf("upload_uuids scope = %v, want the sorted folder allow list", index.gotUUIDs)
	}
	if index.gotLimit != 40 {
		t.Fatalf("fetch limit = %d, want the normal 4x over-fetch of limit 10", index.gotLimit)
	}
	if index.gotExclude != "" {
		t.Fatalf("search must not exclude a file: %q", index.gotExclude)
	}
}

// Above 200 scoped files the allow list would be huge: no upload_uuids scope is
// sent and the over-fetch widens instead.
func TestSearchSemanticFolderScopeLargeSetWidensOverfetch(t *testing.T) {
	const scopedFiles = 201
	folderFiles := make([]model.CloudFile, 0, scopedFiles)
	files := make(map[string]*model.CloudFile, scopedFiles)
	for i := 0; i < scopedFiles; i++ {
		file := cloudFile(fmt.Sprintf("u%d", i), 42)
		file.FolderID = int64Ptr(5)
		folderFiles = append(folderFiles, *file)
		files[file.UploadUUID] = file
	}
	catalog := &fakeFileCatalog{files: files, folderFiles: folderFiles}
	index := &fakeSearchClient{hits: []appts.ChunkHit{
		{UploadUUID: "u0", Text: "命中", Score: 0.8},
	}}
	folderID := int64(5)
	svc := service.NewSearchServiceWithPorts(nil, catalog, &fakeFolderTree{ids: []int64{5}}, nil, index)

	results, err := svc.SearchSemantic(context.Background(), 42, "关键词", &folderID, 10)
	if err != nil {
		t.Fatalf("search: %v", err)
	}
	if len(results) != 1 {
		t.Fatalf("large-scope hit lost: %+v", results)
	}
	if index.gotUUIDs != nil {
		t.Fatalf("large scope must not push hundreds of uuids: %v", index.gotUUIDs)
	}
	if index.gotLimit <= 40 {
		t.Fatalf("large scope must over-fetch beyond the normal 40, got %d", index.gotLimit)
	}
}

func TestSearchSemanticEmptyFolderShortCircuits(t *testing.T) {
	index := &fakeSearchClient{}
	folderID := int64(5)
	svc := service.NewSearchServiceWithPorts(nil, &fakeFileCatalog{files: map[string]*model.CloudFile{}},
		&fakeFolderTree{}, nil, index)
	results, err := svc.SearchSemantic(context.Background(), 42, "q", &folderID, 10)
	if err != nil {
		t.Fatalf("search: %v", err)
	}
	if len(results) != 0 {
		t.Fatalf("empty folder must yield no results: %+v", results)
	}
	if index.calls != 0 {
		t.Fatalf("an empty folder scope must not call the AI core, calls = %d", index.calls)
	}
}

func TestSearchSemanticUnavailable(t *testing.T) {
	disabled := service.NewSearchServiceWithPorts(nil, semanticCatalog(), &fakeFolderTree{}, nil, nil)
	if _, err := disabled.SearchSemantic(context.Background(), 42, "q", nil, 10); !errors.Is(err, service.ErrSemanticUnavailable) {
		t.Fatalf("nil AI-core client must be unavailable, got %v", err)
	}
	down := service.NewSearchServiceWithPorts(nil, semanticCatalog(), &fakeFolderTree{}, nil,
		&fakeSearchClient{err: errors.New("app-ts down")})
	if _, err := down.SearchSemantic(context.Background(), 42, "q", nil, 10); !errors.Is(err, service.ErrSemanticUnavailable) {
		t.Fatalf("AI-core failure must be unavailable, got %v", err)
	}
}

func TestSimilarExcludesSelfAndUsesSummaryOverview(t *testing.T) {
	target := cloudFile("target", 42)
	target.Title = strPtr("目标文档")
	target.ContentHash = strPtr("hash-1")
	other := cloudFile("other", 42)
	catalog := &fakeFileCatalog{files: map[string]*model.CloudFile{"target": target, "other": other}}
	store := &fakeSummaryStore{stored: map[string]*mongostore.StoredSummary{
		"target": {
			Model:       "m",
			ContentHash: "hash-1",
			Summary:     map[string]any{"overview": "目标文件的概述"},
		},
	}}
	summarySvc := service.NewSummaryServiceWithPorts(nil, catalog, store)
	index := &fakeSearchClient{hits: []appts.ChunkHit{
		{UploadUUID: "target", Text: "自身片段", Score: 0.99},
		{UploadUUID: "other", Text: "相似片段", Score: 0.85},
	}}
	svc := service.NewSearchServiceWithPorts(nil, catalog, &fakeFolderTree{}, summarySvc, index)

	results, err := svc.Similar(context.Background(), 42, "target", 5)
	if err != nil {
		t.Fatalf("similar: %v", err)
	}
	if len(results) != 1 || results[0].UploadUUID != "other" {
		t.Fatalf("self must be excluded: %+v", results)
	}
	if !strings.Contains(index.gotQuery, "目标文档") || !strings.Contains(index.gotQuery, "目标文件的概述") {
		t.Fatalf("probe text must combine title and summary overview: %q", index.gotQuery)
	}
	// The self-exclusion is a server-side request parameter (plus the local
	// belt-and-braces filter), not an over-fetch guess.
	if index.gotExclude != "target" {
		t.Fatalf("excludeUploadUuid = %q, want the file itself", index.gotExclude)
	}
	if index.gotUUIDs != nil {
		t.Fatalf("similar must not send an allow list: %v", index.gotUUIDs)
	}
	if index.gotUID != 42 {
		t.Fatalf("search uid = %d", index.gotUID)
	}
}

func TestSimilarFallsBackToTitleWithoutSummary(t *testing.T) {
	target := cloudFile("target", 42)
	catalog := &fakeFileCatalog{files: map[string]*model.CloudFile{"target": target}}
	index := &fakeSearchClient{}
	svc := service.NewSearchServiceWithPorts(nil, catalog, &fakeFolderTree{}, nil, index)
	if _, err := svc.Similar(context.Background(), 42, "target", 5); err != nil {
		t.Fatalf("similar: %v", err)
	}
	if index.gotQuery != "target.pdf" {
		t.Fatalf("probe text = %q, want the file name", index.gotQuery)
	}
}

func TestSimilarNotFoundAndUnavailable(t *testing.T) {
	svc := service.NewSearchServiceWithPorts(nil, semanticCatalog(), &fakeFolderTree{}, nil,
		&fakeSearchClient{})
	if _, err := svc.Similar(context.Background(), 42, "missing", 5); !errors.Is(err, service.ErrNotFound) {
		t.Fatalf("missing file must be ErrNotFound, got %v", err)
	}
	disabled := service.NewSearchServiceWithPorts(nil, semanticCatalog(), &fakeFolderTree{}, nil, nil)
	if _, err := disabled.Similar(context.Background(), 42, "u1", 5); !errors.Is(err, service.ErrSemanticUnavailable) {
		t.Fatalf("disabled search must be unavailable, got %v", err)
	}
}
