package router

import (
	"testing"

	"app-cloud/internal/dto"
	"app-cloud/internal/model"
)

func TestBuildFolderTreeLinear(t *testing.T) {
	rootID := int64(1)
	count := 2
	rows := []model.CloudFolder{
		{ID: 1, Name: "root"},
		{ID: 2, ParentID: &rootID, Name: "child", VideoCount: &count},
		{ID: 3, ParentID: &rootID, Name: "child2"},
		{ID: 4, ParentID: ptrI64(2), Name: "grandchild"},
	}
	got := buildFolderTree(rows, nil)
	if len(got) != 1 || got[0].ID != 1 {
		t.Fatalf("roots = %+v", got)
	}
	if len(got[0].Children) != 2 {
		t.Fatalf("children = %+v", got[0].Children)
	}
	child := findFolderItem(got[0].Children, 2)
	if child == nil || child.VideoCount != 2 || len(child.Children) != 1 || child.Children[0].ID != 4 {
		t.Fatalf("child = %+v", child)
	}
}

func findFolderItem(items []dto.FolderItem, id int64) *dto.FolderItem {
	for i := range items {
		if items[i].ID == id {
			return &items[i]
		}
	}
	return nil
}

func ptrI64(v int64) *int64 { return &v }
