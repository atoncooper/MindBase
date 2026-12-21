package service

import "app-cloud/internal/model"

// Cache cost estimators. Ristretto's byte-budget mode takes a cost per value;
// these estimates deliberately over-count strings/maps a little so a cache
// cannot silently hold hundreds of megabytes of file rows.

func EstimateCloudFileBytes(f model.CloudFile) int64 {
	n := int64(320)
	n += int64(len(f.UploadUUID) + len(f.OriginalName) + len(f.MimeType) + len(f.ObjectKey) + len(f.Bucket))
	if f.ETag != nil {
		n += int64(len(*f.ETag))
	}
	if f.Title != nil {
		n += int64(len(*f.Title))
	}
	if f.Description != nil {
		n += int64(len(*f.Description))
	}
	if f.CoverURL != nil {
		n += int64(len(*f.CoverURL))
	}
	n += int64(len(f.Tags)) * 32
	n += int64(len(f.DocMeta)) * 128
	return n
}

func EstimateFilePageBytes(p FilePage) int64 {
	n := int64(128) + int64(cap(p.Rows))*24
	for i := range p.Rows {
		n += EstimateCloudFileBytes(p.Rows[i])
	}
	return n
}

func EstimateFileSliceBytes(rows []model.CloudFile) int64 {
	n := int64(128) + int64(cap(rows))*24
	for i := range rows {
		n += EstimateCloudFileBytes(rows[i])
	}
	return n
}

func EstimateCachedFileBytes(c CachedFile) int64 {
	if !c.Found {
		return 96
	}
	return EstimateCloudFileBytes(c.File) + 64
}

func EstimateFoldersBytes(rows []model.CloudFolder) int64 {
	n := int64(128) + int64(cap(rows))*32
	for i := range rows {
		n += int64(len(rows[i].Name))*3 + 160
	}
	return n
}
