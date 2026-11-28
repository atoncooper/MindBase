// Console password policy (create / activate / reset): 10..72 bytes, at least
// three of the four character classes (lower / upper / digit / symbol), and the
// password must differ from the username. Self-service change (/api/me/password)
// keeps its historical >=8 rule so existing accounts are not broken mid-session;
// the stricter policy guards every administrator-driven credential write.
package service

import (
	"errors"
	"strings"
	"unicode"
)

// Password policy bounds (bytes — bcrypt's hard input limit is 72).
const (
	MinPasswordBytes = 10
	MaxPasswordBytes = 72
)

// Readable Chinese validation errors (the router returns them verbatim in the
// {"detail": ...} body).
var (
	ErrPasswordLength     = errors.New("密码长度需为 10-72 字节")
	ErrPasswordClasses    = errors.New("密码需至少包含大写字母、小写字母、数字、特殊字符中的三类")
	ErrPasswordSameAsUser = errors.New("密码不能与用户名相同")
)

// ValidatePasswordPolicy enforces the enterprise password policy.
func ValidatePasswordPolicy(username, password string) error {
	if len(password) < MinPasswordBytes || len(password) > MaxPasswordBytes {
		return ErrPasswordLength
	}
	if strings.EqualFold(strings.TrimSpace(password), strings.TrimSpace(username)) {
		return ErrPasswordSameAsUser
	}
	var lower, upper, digit, symbol bool
	for _, r := range password {
		switch {
		case unicode.IsLower(r):
			lower = true
		case unicode.IsUpper(r):
			upper = true
		case unicode.IsDigit(r):
			digit = true
		default:
			symbol = true
		}
	}
	classes := 0
	for _, ok := range []bool{lower, upper, digit, symbol} {
		if ok {
			classes++
		}
	}
	if classes < 3 {
		return ErrPasswordClasses
	}
	return nil
}
