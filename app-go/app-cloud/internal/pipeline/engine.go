// Engine — the document pipeline machinery: MinIO download → extraction
// (text parsers + vision OCR) → Mongo full text → app-ts AI-core ingest.
//
// Chunking, embedding, vector writes and the pgvector cloud_drive_chunks table
// belong to app-ts; app-cloud parses, persists the body and triggers ingest.
// Pure machinery by design: orchestration concerns (L1 summary, routing-graph
// writes) live in the service layer and are injected through VectorizeHooks —
// this package must not import the service package.
package pipeline

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"

	"app-cloud/internal/clients/appts"
	"app-cloud/internal/infra/minio"
	"app-cloud/internal/infra/mongostore"
	"app-cloud/internal/metrics"
	"app-cloud/internal/model"
	"app-cloud/internal/repo"

	"gorm.io/gorm"
)

// AICore — the app-ts AI-core port used by the pipeline (implemented by
// *appts.Client): Ingest chunks/embeds/writes one parsed document's vectors,
// Delete drops every vector of a file. Keeping the port here keeps this
// package free of the HTTP client while still owning its contract.
type AICore interface {
	Ingest(ctx context.Context, uid int64, uploadUUID, sourceType string) (int, error)
	Delete(ctx context.Context, uploadUUID string) error
}

// MaxParsedTextBytes is the largest parsed body accepted for one document.
// The AI core pulls the whole text through /internal/cloud/document-text
// during ingest, so this single cap bounds both the M2M response and the
// ingest work: 8 MiB of UTF-8 is far beyond any legitimate drive document.
// Documents above it are a permanent skip (not_supported), never truncated —
// a silently truncated body would be indexed as if it were the whole file.
const MaxParsedTextBytes = 8 << 20

// largeDocBytes/largeDocSlots bound how many large documents may be held in
// memory simultaneously by the per-replica worker pool. A 50MB source is read
// whole for extraction; without this cap max_workers copies of it can exhaust
// the container during a burst.
const (
	largeDocBytes = 10 << 20
	largeDocSlots = 2
)

// Engine implements the service layer's VectorEngine port (structural
// typing — this package never imports service).
type Engine struct {
	db     *gorm.DB
	minio  *minio.Client
	mongo  *mongostore.MongoStore
	ai     AICore
	files  *repo.FileRepo
	maxDoc int64
	// ocr reads images and image-only PDFs; nil/unconfigured keeps those
	// files not_supported (the pre-OCR behaviour).
	ocr *OCRClient
	// extractPDFImages is the embedded-image extractor for scanned PDFs;
	// injectable so the OCR assembly is testable without binary fixtures.
	extractPDFImages pdfImageExtractor
	largeSem         chan struct{}
}

func NewEngine(db *gorm.DB, mc *minio.Client, mongo *mongostore.MongoStore,
	ai AICore, maxDoc int64) *Engine {
	return &Engine{db: db, minio: mc, mongo: mongo, ai: ai,
		files: repo.NewFileRepo(), maxDoc: maxDoc,
		extractPDFImages: extractPDFImagesPDFCPU,
		largeSem:         make(chan struct{}, largeDocSlots)}
}

// SetOCR attaches the vision OCR client. A nil or unconfigured client is
// accepted: image and scanned-PDF files then stay not_supported.
func (e *Engine) SetOCR(ocr *OCRClient) { e.ocr = ocr }

// VectorizeHooks carries optional service-layer callbacks fired at fixed
// points of the run. Best-effort by contract: hook errors are ignored by the
// engine (durable-state concerns belong to the hook implementation).
type VectorizeHooks struct {
	// AfterExtract fires once the full text is extracted and persisted to
	// Mongo. text is the cleaned document text; contentHash is the sha256 of
	// the downloaded bytes (the idempotency key).
	AfterExtract func(ctx context.Context, f *model.CloudFile, text, contentHash string)
}

// Vectorize runs the full pipeline for one file: parse → Mongo full text →
// app-ts ingest (chunk/embed/versioned vector writes) → metadata. Returns the
// chunk count the AI core wrote (the persisted count when the idempotency
// guard short-circuits).
func (e *Engine) Vectorize(ctx context.Context, f *model.CloudFile, hooks VectorizeHooks) (int, error) {
	if e.ai == nil {
		return 0, fmt.Errorf("%w: app-ts AI core is not configured", ErrIngestUnavailable)
	}
	if f.FileSize > largeDocBytes && e.largeSem != nil {
		select {
		case e.largeSem <- struct{}{}:
			defer func() { <-e.largeSem }()
		case <-ctx.Done():
			return 0, ctx.Err()
		}
	}
	// Pre-check the STORED size before reading the object into memory: the
	// upload path allows multi-GB objects for vectorizable mimes (e.g. a huge
	// pdf), and a full read of one would exhaust worker memory.
	if size, serr := e.minio.ObjectSize(ctx, f.ObjectKey); serr == nil && size > e.maxDoc {
		return 0, fmt.Errorf("%w: stored size %d bytes > limit %d", ErrDocTooLarge, size, e.maxDoc)
	}
	data, err := e.minio.GetObject(ctx, f.ObjectKey)
	if err != nil {
		return 0, fmt.Errorf("minio download: %w", err)
	}
	// Defense in depth: the pre-check may have raced with a concurrent write.
	if int64(len(data)) > e.maxDoc {
		return 0, fmt.Errorf("%w: downloaded %d bytes > limit %d", ErrDocTooLarge, len(data), e.maxDoc)
	}

	contentHash := sha256Hex(data)
	// Idempotency: done + same hash means the AI core already holds this
	// document's vectors. The old vector-store count cross-check is gone with
	// the local index — the persisted chunk count is the authoritative record, and
	// a lost collection is repaired by an explicit reprocess.
	if f.VectorStatus != nil && *f.VectorStatus == "done" && f.ContentHash != nil && *f.ContentHash == contentHash {
		slog.Info("[PIPELINE] already vectorized, content unchanged", "upload_uuid", f.UploadUUID)
		if f.VectorChunkCount != nil {
			return *f.VectorChunkCount, nil
		}
		return 0, nil
	}

	// ── Phase 1: extract text → Mongo ──
	isVideo := strings.HasPrefix(strings.ToLower(f.MimeType), "video/")
	sourceType := "doc"
	if isVideo {
		sourceType = "drive"
	}
	cleaned, source, headings, err := e.extractText(ctx, f, data, contentHash, sourceType)
	if err != nil {
		return 0, err
	}
	if hooks.AfterExtract != nil {
		hooks.AfterExtract(ctx, f, cleaned, contentHash)
	}

	// ── Phase 2: AI core ingest ──
	// app-ts pulls the body back from /internal/cloud/document-text, then
	// chunks, embeds and versions the vector rows in PostgreSQL/pgvector. A 4xx answer
	// means this request/document can never succeed (permanent for this
	// content → not_supported upstream); 5xx/transport/timeout stays retryable.
	chunks, err := e.ai.Ingest(ctx, f.UID, f.UploadUUID, sourceType)
	if err != nil {
		if appts.IsDocumentProblem(err) {
			return 0, fmt.Errorf("%w: %v", ErrIngestRejected, err)
		}
		return 0, fmt.Errorf("app-ts ingest: %w", err)
	}
	if chunks <= 0 {
		return 0, fmt.Errorf("%w: %s produced no chunks", ErrIngestRejected, f.UploadUUID)
	}

	// ── Phase 3: metadata (doc_parser + doc_meta + content_hash, success only) ──
	// content_hash closes the idempotency gate above: the next run of the
	// same unchanged content short-circuits instead of re-embedding.
	docMeta := map[string]any{}
	if len(headings) > 0 {
		docMeta["headings"] = headings
	}
	docMeta["source"] = source
	docMeta["source_type"] = sourceType
	metaJSON, _ := json.Marshal(docMeta)
	metaStr := string(metaJSON)
	_ = e.files.UpdateMeta(e.db, f.UploadUUID, f.UID, map[string]any{
		"doc_parser":   source,
		"doc_meta":     metaStr,
		"content_hash": contentHash,
	})

	return chunks, nil
}

// extractText extracts and persists the full text to Mongo. Video files have
// no text source after the Bilibili/ASR domain removal and map to a permanent
// not_supported state upstream.
func (e *Engine) extractText(ctx context.Context, f *model.CloudFile, data []byte,
	contentHash, sourceType string) (string, string, []Heading, error) {
	parsed, err := e.parseDocument(ctx, f, data)
	if err != nil {
		return "", "", nil, err
	}
	// The AI core reads this body back through the M2M endpoint, which rejects
	// oversized answers; classify it here as a permanent skip instead of
	// persisting text no ingest could ever consume.
	if len(parsed.Text) > MaxParsedTextBytes {
		return "", "", nil, fmt.Errorf("%w: parsed text %d bytes > ingest limit %d",
			ErrDocTooLarge, len(parsed.Text), MaxParsedTextBytes)
	}
	if err := e.mongo.UpsertParsedDocument(ctx, f.UploadUUID, f.UID,
		f.OriginalName, sourceType, parsed.Source, parsed.Text, contentHash,
		map[string]any{
			"headings":    headingsToAny(parsed.Headings),
			"source":      parsed.Source,
			"source_type": sourceType,
		}); err != nil {
		return "", "", nil, fmt.Errorf("mongo upsert parsed doc: %w", err)
	}
	return parsed.Text, parsed.Source, parsed.Headings, nil
}

// parseDocument selects the text source for one file: image → vision OCR,
// other documents → the text parsers. Image-only PDFs fall back to OCR of
// their embedded page images when it is configured. Video files carry no
// extractable text and are rejected as a permanent skip.
func (e *Engine) parseDocument(ctx context.Context, f *model.CloudFile, data []byte) (*Parsed, error) {
	if isVideoMime(f.MimeType) {
		return nil, ErrVideoNotExtractable
	}
	if IsImageFile(f.MimeType, f.OriginalName) {
		return e.ocrImage(ctx, f, data)
	}
	parsed, err := Extract(f.MimeType, f.OriginalName, data)
	if err != nil && errors.Is(err, ErrEmptyPDFText) && isPDFFile(f.MimeType, f.OriginalName) {
		return e.ocrScannedPDF(ctx, f, data)
	}
	return parsed, err
}

// ParseDocument runs the file-to-text routing without MinIO or Mongo access:
// video files are rejected (their text comes from the ASR store, which this
// entry point deliberately does not touch), images go through vision OCR,
// image-only PDFs through OCR of their embedded page images, and everything
// else through the text parsers. It exposes the extraction decision for
// black-box tests and future callers; the vectorize pipeline keeps using the
// engine directly.
func ParseDocument(ctx context.Context, ocr *OCRClient, mimeType, filename string, data []byte) (*Parsed, error) {
	e := &Engine{ocr: ocr, extractPDFImages: extractPDFImagesPDFCPU}
	return e.parseDocument(ctx, &model.CloudFile{OriginalName: filename, MimeType: mimeType}, data)
}

// ocrImage runs vision OCR over a single uploaded image.
func (e *Engine) ocrImage(ctx context.Context, f *model.CloudFile, data []byte) (*Parsed, error) {
	if !e.ocr.Enabled() {
		// Same permanent-skip semantics images had before OCR existed.
		return nil, fmt.Errorf("%w: %s", ErrOCRDisabled, f.OriginalName)
	}
	mime := NormalizeImageMime(f.MimeType, data)
	if mime == "" {
		metrics.OCRTotal.WithLabelValues("unsupported").Inc()
		return nil, fmt.Errorf("%w: %q", ErrOCRUnsupportedImage, f.MimeType)
	}
	text, err := e.ocr.Recognize(ctx, OCRImage{Data: data, MimeType: mime})
	if err != nil {
		metrics.OCRTotal.WithLabelValues(ocrResultLabel(err)).Inc()
		return nil, fmt.Errorf("ocr image %s: %w", f.UploadUUID, err)
	}
	metrics.OCRTotal.WithLabelValues("ok").Inc()
	return &Parsed{Text: text, Source: "ocr"}, nil
}

// ocrScannedPDF OCRs the embedded page images of an image-only PDF. Images
// that individually cannot be read are skipped so the readable pages still
// land; any transient gateway failure aborts the run as retryable.
func (e *Engine) ocrScannedPDF(ctx context.Context, f *model.CloudFile, data []byte) (*Parsed, error) {
	if !e.ocr.Enabled() {
		// Keep the pre-OCR permanent skip for scanned PDFs.
		return nil, ErrEmptyPDFText
	}
	extract := e.extractPDFImages
	if extract == nil {
		extract = extractPDFImagesPDFCPU
	}
	images, err := extract(data, e.ocr.MaxPDFPages(), e.ocr.MaxImages(), e.ocr.MaxImageBytes())
	if err != nil {
		slog.Warn("[PIPELINE_OCR] scanned PDF image extraction failed — treated as no extractable content",
			"upload_uuid", f.UploadUUID, "err", err)
		return nil, fmt.Errorf("%w: %v", ErrEmptyPDFText, err)
	}
	if len(images) == 0 {
		return nil, ErrEmptyPDFText
	}
	var b strings.Builder
	recognized := 0
	for _, img := range images {
		text, oerr := e.ocr.Recognize(ctx, OCRImage{Data: img.Data, MimeType: img.MimeType})
		if oerr != nil {
			if IsPermanentOCRError(oerr) {
				// One unusable image must not discard the readable pages.
				metrics.OCRTotal.WithLabelValues("unsupported").Inc()
				continue
			}
			metrics.OCRTotal.WithLabelValues("error").Inc()
			return nil, fmt.Errorf("ocr scanned pdf %s (page %d): %w", f.UploadUUID, img.Page, oerr)
		}
		text = strings.TrimSpace(text)
		if text == "" {
			continue
		}
		recognized++
		b.WriteString(text)
		b.WriteString("\n\n")
	}
	if recognized == 0 {
		metrics.OCRTotal.WithLabelValues("unsupported").Inc()
		return nil, ErrOCRNoContent
	}
	metrics.OCRTotal.WithLabelValues("ok").Inc()
	return &Parsed{Text: strings.TrimSpace(b.String()), Source: "ocr"}, nil
}

// DeleteVectors removes every vector of one file from the AI core (purge
// path). Best-effort by contract: the caller logs and continues.
func (e *Engine) DeleteVectors(ctx context.Context, uploadUUID string) error {
	if e.ai == nil {
		return nil
	}
	return e.ai.Delete(ctx, uploadUUID)
}

func sha256Hex(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func headingsToAny(hs []Heading) []map[string]any {
	out := make([]map[string]any, 0, len(hs))
	for _, h := range hs {
		out = append(out, map[string]any{"level": h.Level, "text": h.Text})
	}
	return out
}

// ErrDocTooLarge marks a stored document beyond the vectorization size
// limit — permanent for this content (mapped to not_supported upstream).
var ErrDocTooLarge = errors.New("document exceeds the vectorization size limit")

// ErrVideoNotExtractable marks video files: the Bilibili/ASR domain was
// removed, so there is no transcript source. Permanent for this content.
var ErrVideoNotExtractable = errors.New("video files have no extractable text (ASR domain removed)")

// ErrIngestRejected marks a document the app-ts AI core refused (HTTP 4xx) or
// that chunked to nothing. Permanent for this content: mapping it to
// not_supported stops the file from re-entering the pipeline forever.
var ErrIngestRejected = errors.New("AI core rejected the document")

// ErrIngestUnavailable marks a pipeline run with no AI-core client wired. Only
// reachable through a mis-assembled engine; retryable once the wiring is fixed.
var ErrIngestUnavailable = errors.New("AI core unavailable")
