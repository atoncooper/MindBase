package service

import (
	"bytes"
	"encoding/base64"
	"errors"
	"image"
	_ "image/jpeg"
	_ "image/png"
	"strings"

	"app-admin/internal/dto"
	"app-admin/internal/model"
	"app-admin/internal/repo"
)

var ErrInvalidAvatar = errors.New("头像须为不超过 64 KB 的 PNG 或 JPEG 图片，尺寸不能超过 1024 × 1024")

func profileOf(user *model.AdminUser) *dto.Profile {
	email := ""
	if user.Email != nil {
		email = *user.Email
	}
	return &dto.Profile{Username: user.Username, DisplayName: user.DisplayName, Email: email, Avatar: user.Avatar, Phone: user.Phone, Department: user.Department, Title: user.Title, Location: user.Location, Bio: user.Bio}
}

func (a *AuthService) GetProfile(id int64) (*dto.Profile, error) {
	user, err := repo.GetUserByID(id)
	if err != nil {
		return nil, err
	}
	if user == nil {
		return nil, repo.ErrUserNotFound
	}
	return profileOf(user), nil
}

func (a *AuthService) UpdateProfile(id int64, actor string, req dto.ProfileUpdate, ip string) (*dto.Profile, error) {
	user, err := repo.GetUserByID(id)
	if err != nil {
		return nil, err
	}
	if user == nil {
		return nil, repo.ErrUserNotFound
	}
	updates := map[string]any{}
	fields := []string{}
	if req.DisplayName != nil {
		value, err := validateDisplayName(*req.DisplayName, user.Username)
		if err != nil {
			return nil, err
		}
		updates["display_name"] = value
		fields = append(fields, "displayName")
	}
	if req.Email != nil {
		email, err := validateConsoleEmail(*req.Email)
		if err != nil {
			return nil, err
		}
		if email != nil {
			existing, err := repo.GetUserByEmail(*email)
			if err != nil {
				return nil, err
			}
			if existing != nil && existing.ID != id {
				return nil, repo.ErrEmailExists
			}
			updates["email"] = *email
		} else {
			updates["email"] = nil
		}
		fields = append(fields, "email")
	}
	if req.Avatar != nil {
		if err := validateAvatar(*req.Avatar); err != nil {
			return nil, err
		}
		updates["avatar"] = *req.Avatar
		fields = append(fields, "avatar")
	}
	for _, field := range []struct {
		input                   *string
		label, column, jsonName string
		max                     int
	}{
		{req.Phone, "手机号", "phone", "phone", 32},
		{req.Department, "部门", "department", "department", 64},
		{req.Title, "职位", "title", "title", 64},
		{req.Location, "地区", "location", "location", 128},
		{req.Bio, "个人简介", "bio", "bio", 255},
	} {
		if field.input == nil {
			continue
		}
		value, err := validateField(field.label, *field.input, field.max)
		if err != nil {
			return nil, err
		}
		updates[field.column] = value
		fields = append(fields, field.jsonName)
	}
	if len(fields) == 0 {
		return nil, &ValidationError{Msg: "没有可更新的资料"}
	}
	if err := repo.UpdateOwnProfile(id, actor, updates, strings.Join(fields, ","), ip); err != nil {
		return nil, err
	}
	return a.GetProfile(id)
}

func validateAvatar(value string) error {
	if value == "" {
		return nil
	}
	if len(value) > 90000 {
		return ErrInvalidAvatar
	}
	parts := strings.SplitN(value, ",", 2)
	if len(parts) != 2 || (parts[0] != "data:image/png;base64" && parts[0] != "data:image/jpeg;base64") {
		return ErrInvalidAvatar
	}
	data, err := base64.StdEncoding.Strict().DecodeString(parts[1])
	if err != nil || len(data) == 0 || len(data) > 64*1024 {
		return ErrInvalidAvatar
	}
	config, format, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || config.Width <= 0 || config.Height <= 0 || config.Width > 1024 || config.Height > 1024 || "data:image/"+format+";base64" != parts[0] {
		return ErrInvalidAvatar
	}
	if _, _, err = image.Decode(bytes.NewReader(data)); err != nil {
		return ErrInvalidAvatar
	}
	return nil
}
