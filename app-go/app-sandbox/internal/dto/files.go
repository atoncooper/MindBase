package dto

import "app-sandbox/internal/service"

type FileReadResponse struct {
	Path       string `json:"path"`
	Content    string `json:"content"`
	Offset     int64  `json:"offset"`
	Bytes      int64  `json:"bytes"`
	TotalBytes int64  `json:"totalBytes"`
	HasMore    bool   `json:"hasMore"`
	NextOffset int64  `json:"nextOffset"`
}

func NewFileReadResponse(value *service.FileReadResult) FileReadResponse {
	return FileReadResponse(*value)
}

type FileWriteResponse struct {
	Path  string `json:"path"`
	Bytes int64  `json:"bytes"`
}

func NewFileWriteResponse(value *service.FileWriteResult) FileWriteResponse {
	return FileWriteResponse(*value)
}

type ArtifactReadResponse struct {
	ExecutionID string `json:"executionId"`
	Name        string `json:"name"`
	ContentType string `json:"contentType"`
	Encoding    string `json:"encoding"` // utf8 | base64
	Binary      bool   `json:"binary"`
	Content     string `json:"content"`
	Offset      int64  `json:"offset"`
	Bytes       int64  `json:"bytes"`
	TotalBytes  int64  `json:"totalBytes"`
	HasMore     bool   `json:"hasMore"`
	NextOffset  int64  `json:"nextOffset"`
}

func NewArtifactReadResponse(value *service.ArtifactReadResult) ArtifactReadResponse {
	return ArtifactReadResponse(*value)
}

type ExecutionOutputResponse struct {
	ExecutionID string `json:"executionId"`
	Stream      string `json:"stream"`
	Content     string `json:"content"`
	Offset      int64  `json:"offset"`
	Bytes       int64  `json:"bytes"`
	TotalBytes  int64  `json:"totalBytes"`
	SourceBytes int64  `json:"sourceBytes"`
	Truncated   bool   `json:"truncated"`
	HasMore     bool   `json:"hasMore"`
	NextOffset  int64  `json:"nextOffset"`
}

func NewExecutionOutputResponse(value *service.ExecutionOutput) ExecutionOutputResponse {
	return ExecutionOutputResponse(*value)
}

type WriteFileRequest struct {
	Path      string `json:"path"`
	Content   string `json:"content"`
	Encoding  string `json:"encoding"`
	ProjectID string `json:"projectId"`
	Purpose   string `json:"purpose"`
}
