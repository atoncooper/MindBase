// Console authentication: bcrypt login against admin_user, DB-backed session
// tokens (admin_session table, sliding 12h expiry), HttpOnly cookie
// admin_session, failed-login budgets per IP and per account+IP, an
// account-wide audit counter, and an audit trail. Device / IP binding of
// live sessions is enforced by the router; this service is the credential +
// session authority. The role gate (viewer read-only / admin writes) also lives
// in the router.
package service

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"time"

	"app-admin/internal/model"
	"app-admin/internal/repo"

	"golang.org/x/crypto/bcrypt"
)

const (
	// Default per-IP budget: stops one host hammering the login endpoint.
	defaultMaxFailsPerIP = 10
	defaultIPWindow      = time.Minute
	// Default per-account budget: stops credential stuffing spread over many
	// addresses, so the window is intentionally much longer.
	defaultMaxFailsPerAccount = 10
	defaultAccountWindow      = 15 * time.Minute

	defaultTTL   = 12 * time.Hour
	sessionBytes = 32 // -> 64 hex chars, fits session_token varchar(128)

	// devicePrefixLen is how many hex chars of the device fingerprint are used
	// for audit comparison/details; the full hash stays server-side.
	devicePrefixLen = 12

	// Limit the account and source pair, not the account globally.
	maxFailedLogins     = 5
	accountLockDuration = 15 * time.Minute
)

var (
	ErrThrottled          = errors.New("too many failed attempts")
	ErrInvalidCredentials = errors.New("invalid credentials")
	// Lifecycle rejections (the router returns the Chinese contract messages):
	// disabled account, not-yet-activated (invited) account, and an account
	// under a temporary lockout.
	ErrLoginAccountDisabled = errors.New("account disabled")
	ErrLoginAccountInvited  = errors.New("account not activated")
	ErrLoginAccountLocked   = errors.New("account locked")
	ErrPasswordUnchanged    = errors.New("新密码不能与当前密码相同")
)

// LoginFailure reports remaining attempts for an account and source pair.
type LoginFailure struct{ Remaining int }

func (e *LoginFailure) Error() string { return ErrInvalidCredentials.Error() }
func (e *LoginFailure) Unwrap() error { return ErrInvalidCredentials }

type LoginThrottled struct{ RetryAfter int }

func (e *LoginThrottled) Error() string { return ErrThrottled.Error() }
func (e *LoginThrottled) Unwrap() error { return ErrThrottled }

// dummyPasswordHash equalises the credential-check timing for unknown accounts:
// without it, a missing user returns before bcrypt and leaks username existence.
var dummyPasswordHash = func() []byte {
	hash, _ := bcrypt.GenerateFromPassword([]byte("invalid-credential-timing-equalizer"), bcrypt.DefaultCost)
	return hash
}()

// LoginLimits configures the two failed-login budgets. Zero (or negative)
// fields fall back to the defaults.
type LoginLimits struct {
	IPMax                int
	IPWindowSeconds      int
	AccountMax           int
	AccountWindowSeconds int
}

// failBudget is one independent sliding-window failure counter. All access
// happens under AuthService.mu.
type failBudget struct {
	max    int
	window time.Duration
	fails  map[string]int
	start  time.Time
}

func (b *failBudget) roll(now time.Time) {
	if now.Sub(b.start) >= b.window {
		b.fails = make(map[string]int)
		b.start = now
	}
}

func (b *failBudget) allow(key string, now time.Time) bool {
	b.roll(now)
	return b.fails[key] < b.max
}

func (b *failBudget) fail(key string, now time.Time) {
	b.roll(now)
	b.fails[key]++
}

func (b *failBudget) reset(key string) { delete(b.fails, key) }

// AuthService owns login / session / password flows and failure budgets.
type AuthService struct {
	ttl time.Duration

	mu      sync.Mutex
	ip      failBudget
	account failBudget
	pairs   map[string]pairFailure
}

type pairFailure struct {
	count   int
	expires time.Time
}

// NewAuthService keeps the original constructor shape and the default budgets.
func NewAuthService(ttlMinutes int) *AuthService {
	return NewAuthServiceWithLimits(ttlMinutes, LoginLimits{})
}

// NewAuthServiceWithLimits builds the service with explicit login budgets
// (zero values fall back to 10 fails / 60s per IP and 10 fails / 900s per
// account).
func NewAuthServiceWithLimits(ttlMinutes int, lim LoginLimits) *AuthService {
	ttl := defaultTTL
	if ttlMinutes > 0 {
		ttl = time.Duration(ttlMinutes) * time.Minute
	}
	now := time.Now()
	return &AuthService{
		ttl:   ttl,
		pairs: make(map[string]pairFailure),
		ip: failBudget{
			max:    positiveOr(lim.IPMax, defaultMaxFailsPerIP),
			window: secondsOr(lim.IPWindowSeconds, defaultIPWindow),
			fails:  make(map[string]int),
			start:  now,
		},
		account: failBudget{
			max:    positiveOr(lim.AccountMax, defaultMaxFailsPerAccount),
			window: secondsOr(lim.AccountWindowSeconds, defaultAccountWindow),
			fails:  make(map[string]int),
			start:  now,
		},
	}
}

func positiveOr(value, fallback int) int {
	if value > 0 {
		return value
	}
	return fallback
}

func secondsOr(value int, fallback time.Duration) time.Duration {
	if value > 0 {
		return time.Duration(value) * time.Second
	}
	return fallback
}

// ── throttle ─────────────────────────────────────────────────────────────

// Allow reports whether the IP still has failure budget left in its window.
func (a *AuthService) Allow(ip string) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.ip.allow(ip, time.Now())
}

// Fail counts one failed credential attempt for the IP.
func (a *AuthService) Fail(ip string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.ip.fail(ip, time.Now())
}

// Reset clears the IP failure counter after a success.
func (a *AuthService) Reset(ip string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.ip.reset(ip)
}

// AllowAccount reports whether the account still has failure budget left. The
// account window is independent of the IP window, so rotating addresses does
// not extend the budget of a single account.
func (a *AuthService) AllowAccount(username string) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.account.allow(normalizeAccount(username), time.Now())
}

// FailAccount counts one failed credential attempt for the account.
func (a *AuthService) FailAccount(username string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.account.fail(normalizeAccount(username), time.Now())
}

// ResetAccount clears the account failure counter after a success.
func (a *AuthService) ResetAccount(username string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.account.reset(normalizeAccount(username))
}

func normalizeAccount(username string) string {
	return strings.ToLower(strings.TrimSpace(username))
}

func pairKey(username, ip string) string { return normalizeAccount(username) + "\x00" + ip }

func (a *AuthService) pairRetryAfter(username, ip string) int {
	a.mu.Lock()
	defer a.mu.Unlock()
	key := pairKey(username, ip)
	p := a.pairs[key]
	if !p.expires.After(time.Now()) {
		delete(a.pairs, key)
		return 0
	}
	if p.count < maxFailedLogins {
		return 0
	}
	return int(time.Until(p.expires).Seconds()) + 1
}

func (a *AuthService) failPair(username, ip string) int {
	a.mu.Lock()
	defer a.mu.Unlock()
	now := time.Now()
	for key, entry := range a.pairs {
		if !entry.expires.After(now) {
			delete(a.pairs, key)
		}
	}
	key := pairKey(username, ip)
	p := a.pairs[key]
	if p.count == 0 {
		p.expires = now.Add(time.Hour)
	}
	p.count++
	if p.count == maxFailedLogins {
		p.expires = now.Add(accountLockDuration)
	}
	a.pairs[key] = p
	return p.count
}

func (a *AuthService) resetPair(username, ip string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	delete(a.pairs, pairKey(username, ip))
}

func (a *AuthService) failedLogin(name, ip, auditName, auditDetail string) error {
	a.Fail(ip)
	a.FailAccount(name)
	count := a.failPair(name, ip)
	if !a.AllowAccount(name) {
		auditDetail += " account_failure_budget_exceeded=true"
	}
	recordAuditBestEffort(ip, auditName, "login_failed", auditDetail+" reason=invalid_credentials")
	if count >= 3 {
		return &LoginFailure{Remaining: maxFailedLogins - count}
	}
	return ErrInvalidCredentials
}

// ── login / session / password ───────────────────────────────────────────

// Login verifies credentials and issues a session. The IP and account+IP
// budgets are checked first; the account-wide budget is audit-only so it
// cannot be used to deny a victim access. On success the counters reset,
// the session row stores the device fingerprint, last_login_at is
// stamped and the ledger records the login plus first-sighting warnings for a
// new device / address. Empty credentials are a fresh visitor, not an attack,
// and never burn budget.
func (a *AuthService) Login(username, password, ip, userAgent, deviceHash string) (*model.AdminUser, string, error) {
	name := strings.TrimSpace(username)
	if name == "" || strings.TrimSpace(password) == "" {
		return nil, "", ErrInvalidCredentials
	}
	if !a.Allow(ip) {
		return nil, "", ErrThrottled
	}
	if retry := a.pairRetryAfter(name, ip); retry > 0 {
		return nil, "", &LoginThrottled{RetryAfter: retry}
	}
	user, err := repo.GetUserByUsername(name)
	if err != nil {
		return nil, "", err
	}
	if user == nil {
		// Burn a bcrypt comparison even for unknown usernames (timing equaliser).
		_ = bcrypt.CompareHashAndPassword(dummyPasswordHash, []byte(password))
		return nil, "", a.failedLogin(name, ip, truncateRunes(name, 64),
			"ip="+truncateStr(ip, 60)+" device="+devicePrefix(deviceHash))
	}
	// Lifecycle / lock gates run before the password comparison so the caller
	// gets a precise reason (disabled / unactivated / locked) instead of a
	// generic credential error.
	status := user.Status
	if status == "" {
		status = model.AdminStatusActive // rows predating the lifecycle columns
	}
	baseDetail := "ip=" + truncateStr(ip, 60) + " device=" + devicePrefix(deviceHash)
	switch status {
	case model.AdminStatusDisabled:
		recordAuditBestEffort(ip, user.Username, "login_blocked", baseDetail+" reason=disabled")
		return nil, "", ErrLoginAccountDisabled
	case model.AdminStatusInvited:
		recordAuditBestEffort(ip, user.Username, "login_blocked", baseDetail+" reason=invited")
		return nil, "", ErrLoginAccountInvited
	}
	if bcrypt.CompareHashAndPassword([]byte(user.PasswordHash), []byte(password)) != nil {
		return nil, "", a.failedLogin(name, ip, user.Username, baseDetail)
	}
	a.Reset(ip)
	a.ResetAccount(name)
	a.resetPair(name, ip)

	// Housekeeping + fresh session.
	if err := repo.PurgeExpiredSessions(); err != nil {
		return nil, "", err
	}
	token, err := newSessionToken()
	if err != nil {
		return nil, "", err
	}
	now := time.Now()
	if err := repo.CreateSession(token, user.ID, ip, userAgent, deviceHash, now.Add(a.ttl)); err != nil {
		return nil, "", err
	}
	if err := repo.TouchLogin(user.ID, ip); err != nil {
		return nil, "", err
	}
	// First-sighting warnings compare against the PREVIOUS login history, so
	// they are resolved before the current login row is written; the login
	// entry itself closes the sequence.
	a.alertNewDeviceOrIP(user.Username, ip, deviceHash)
	recordAuditBestEffort(ip, user.Username, "login", loginDetail(ip, deviceHash, userAgent))
	return user, token, nil
}

// ResolveSession loads a valid session. The router applies the device / IP
// binding checks before sliding its expiry, so a rejected session is never
// renewed here.
func (a *AuthService) ResolveSession(token string) (*repo.SessionBundle, error) {
	if token == "" {
		return nil, errors.New("empty session token")
	}
	return repo.GetSession(token)
}

// TouchSession slides the session expiry forward (called once the device / IP
// binding checks pass, so a rejected request cannot extend its lifetime).
func (a *AuthService) TouchSession(token string) error {
	return repo.TouchSession(token, time.Now().Add(a.ttl))
}

// Logout deletes exactly the presented session (so only the current device
// signs out) and records the audit row.
func (a *AuthService) Logout(username, token, ip string) error {
	if token == "" {
		return nil
	}
	if err := repo.DeleteSession(token); err != nil {
		return err
	}
	detail := "ip=" + truncateStr(ip, 60)
	return repo.RecordAuditWithIP(ip, username, "logout", "", "", detail)
}

// ChangePassword validates the old password, enforces a minimum length and
// clears must_change_password. Allowed for ANY logged-in account regardless of
// role: the admin-only gate covers moderation writes, not password changes.
func (a *AuthService) ChangePassword(user *model.AdminUser, oldPassword, newPassword string, requestInfo ...string) error {
	if len(newPassword) < 8 {
		return repo.ErrWeakPassword
	}
	if bcrypt.CompareHashAndPassword([]byte(user.PasswordHash), []byte(oldPassword)) != nil {
		return repo.ErrWrongOldPass
	}
	if bcrypt.CompareHashAndPassword([]byte(user.PasswordHash), []byte(newPassword)) == nil {
		return ErrPasswordUnchanged
	}
	if err := ValidatePasswordPolicy(user.Username, newPassword); err != nil {
		return err
	}
	ip, token := "", ""
	if len(requestInfo) > 0 {
		ip = requestInfo[0]
	}
	if len(requestInfo) > 1 {
		token = requestInfo[1]
	}
	return repo.ChangeOwnPassword(user, newPassword, token, ip)
}

// TTLSeconds is used for the cookie Max-Age.
func (a *AuthService) TTLSeconds() int {
	return int(a.ttl.Seconds())
}

// loginDetail is the ledger shape shared by the history queries: the address
// and the device fingerprint prefix are always present so a later login can be
// compared against them.
func loginDetail(ip, deviceHash, userAgent string) string {
	return "ip=" + truncateStr(ip, 60) +
		" device=" + devicePrefix(deviceHash) +
		" ua=" + truncateStr(userAgent, 100)
}

// alertNewDeviceOrIP writes a first-sighting warning when the account already
// has login history but this device / address never appeared in it. Best
// effort: a missing warning must never block a successful login.
func (a *AuthService) alertNewDeviceOrIP(username, ip, deviceHash string) {
	hasHistory, err := repo.HasAuditDetail(username, "login", "ip=")
	if err != nil || !hasHistory {
		return
	}
	detail := "ip=" + truncateStr(ip, 60) + " device=" + devicePrefix(deviceHash)
	if deviceHash != "" {
		seen, err := repo.HasAuditDetail(username, "login", "device="+devicePrefix(deviceHash)+" ua=")
		if err == nil && !seen {
			recordAuditBestEffort(ip, username, "login_new_device", detail)
		}
	}
	seen, err := repo.HasAuditDetail(username, "login", "ip="+truncateStr(ip, 60)+" device=")
	if err == nil && !seen {
		recordAuditBestEffort(ip, username, "login_new_ip", detail)
	}
}

func recordAuditBestEffort(ip, adminName, action, detail string) {
	if err := repo.RecordAuditWithIP(ip, adminName, action, "", "", detail); err != nil {
		slog.Warn("[AUTH] audit write failed", "action", action, "err", err)
	}
}

func devicePrefix(hash string) string {
	if len(hash) > devicePrefixLen {
		return hash[:devicePrefixLen]
	}
	return hash
}

func newSessionToken() (string, error) {
	b := make([]byte, sessionBytes)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

func truncateStr(s string, n int) string {
	if len(s) > n {
		return s[:n]
	}
	return s
}
