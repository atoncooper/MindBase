package service

import (
	"bytes"
	"encoding/base64"
	"strings"
	"sync"
	"testing"
)

func TestValidateShareCode(t *testing.T) {
	cases := []struct {
		in      string
		want    string
		wantErr bool
	}{
		{"", "", false},
		{" -- ", "", false},
		{" 12-34 ", "1234", false},
		{"abc", "ABC", false},
		{"ab", "", true},
		{"中文12", "", true},
		{"ab!c", "", true},
		{"12345678901234567", "", true},
	}
	for _, tc := range cases {
		got, err := validateShareCode(tc.in)
		if tc.wantErr {
			if err == nil {
				t.Fatalf("validateShareCode(%q) = %q, want error", tc.in, got)
			}
			continue
		}
		if err != nil || got != tc.want {
			t.Fatalf("validateShareCode(%q) = %q, %v; want %q, nil", tc.in, got, err, tc.want)
		}
	}
}

func TestExtractionCodeHashRoundTrip(t *testing.T) {
	stored, err := hashExtractionCodePBKDF2("1234")
	if err != nil {
		t.Fatal(err)
	}
	if !matchExtractionCode("1234", stored) {
		t.Fatal("fresh PBKDF2 code did not match")
	}
	if matchExtractionCode("1235", stored) {
		t.Fatal("wrong code matched PBKDF2 hash")
	}
	// Legacy rows remain verifiable.
	if !matchExtractionCode("1234", hashExtractionCode("1234")) {
		t.Fatal("legacy hash did not match")
	}
}

// cloud_shares.extraction_code is varchar(255) (previously varchar(64), which
// overflowed MySQL 1406 for the PBKDF2 fallback and max-length AES-GCM codes).
const extractionCodeSchemaWidth = 255

// resetExtractionCipherForTest clears the process-global key cache so a test
// can exercise a specific key configuration deterministically; callers must
// restore it via t.Cleanup.
func resetExtractionCipherForTest() {
	codeCipherOnce = sync.Once{}
	codeAEAD = nil
	codeCipherErr = nil
}

// TestExtractionCodeStoredLengthsFitWidenedColumn pins the exact stored sizes:
// legacy SHA-256 = 64, PBKDF2 fallback = 69 (min and max codes alike; it was
// the 64-char column's overflow), encrypted max 16-char code = 66.
func TestExtractionCodeStoredLengthsFitWidenedColumn(t *testing.T) {
	// Legacy fixed-pepper SHA-256 hex.
	if got := len(hashExtractionCode("ABC")); got != 64 || got > extractionCodeSchemaWidth {
		t.Fatalf("legacy stored length = %d, want 64 <= %d", got, extractionCodeSchemaWidth)
	}

	// PBKDF2 fallback for the minimum 3-char and maximum 16-char codes:
	// "p1:" (3) + RawURL(salt 16) (22) + ":" (1) + RawURL(key 32) (43) = 69.
	wantPBKDF2 := len(pbkdf2Prefix) +
		base64.RawURLEncoding.EncodedLen(pbkdf2SaltBytes) + 1 +
		base64.RawURLEncoding.EncodedLen(pbkdf2DerivedBytes)
	if wantPBKDF2 != 69 {
		t.Fatalf("PBKDF2 format length = %d, want 69", wantPBKDF2)
	}
	if wantPBKDF2 <= 64 {
		t.Fatalf("PBKDF2 stored format (%d) must exceed the old varchar(64) to document the bug it fixed", wantPBKDF2)
	}
	for _, code := range []string{"ABC", "abc-123", "ABCDEFGHIJKLMNOP"} {
		stored, err := hashExtractionCodePBKDF2(code)
		if err != nil {
			t.Fatalf("hash %q: %v", code, err)
		}
		if len(stored) != wantPBKDF2 {
			t.Fatalf("PBKDF2 stored length for %q = %d, want %d", code, len(stored), wantPBKDF2)
		}
		if len(stored) > extractionCodeSchemaWidth {
			t.Fatalf("PBKDF2 stored length %d exceeds varchar(%d)", len(stored), extractionCodeSchemaWidth)
		}
		if !strings.HasPrefix(stored, pbkdf2Prefix) || !matchExtractionCode(code, stored) {
			t.Fatalf("PBKDF2 stored value for %q does not round-trip", code)
		}
	}

	// AES-GCM v1 for the maximum 16-char code:
	// "enc:v1:" (7) + RawURL(nonce 12 + plaintext 16 + tag 16 = 44 bytes) (59) = 66.
	const maxCodeLen = 16
	wantEncrypted := len(encCodePrefix) +
		base64.RawURLEncoding.EncodedLen(12+maxCodeLen+16)
	if wantEncrypted != 66 {
		t.Fatalf("encrypted max-code format length = %d, want 66", wantEncrypted)
	}
	if wantEncrypted > extractionCodeSchemaWidth {
		t.Fatalf("encrypted max-code length %d exceeds varchar(%d)", wantEncrypted, extractionCodeSchemaWidth)
	}
	if wantEncrypted <= 64 {
		t.Fatalf("encrypted max-code length %d must exceed old varchar(64) to document the overflow", wantEncrypted)
	}
}

// TestEncryptedExtractionCodeMaxLengthFitsWidenedColumn actually encrypts a
// 16-char code with a valid AES-256 key and checks the stored ciphertext is
// 66 chars, decrypts/matches, and fits the widened column.
func TestEncryptedExtractionCodeMaxLengthFitsWidenedColumn(t *testing.T) {
	resetExtractionCipherForTest()
	t.Cleanup(resetExtractionCipherForTest)
	key := base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{0x42}, 32))
	t.Setenv("SECURITY__API_KEY_ENCRYPTION_KEY", key)
	t.Setenv("SECURITY__API_KEY_ENCRYPTION_KEY_FILE", "")
	if !encryptionAvailable() {
		t.Fatalf("encryption should be available with a valid 32-byte key (err %v)", codeCipherErr)
	}

	const code = "ABCDEFGHIJKLMNOP" // 16 chars, maximum accepted length
	stored, err := encryptCode(normalizeCode(code))
	if err != nil {
		t.Fatalf("encryptCode: %v", err)
	}
	if len(stored) != 66 {
		t.Fatalf("encrypted stored length = %d, want 66 (value %q)", len(stored), stored)
	}
	if len(stored) <= 64 || len(stored) > extractionCodeSchemaWidth {
		t.Fatalf("encrypted stored length %d must be >64 and <=%d", len(stored), extractionCodeSchemaWidth)
	}
	if !isEncryptedCode(stored) || !matchExtractionCode(code, stored) {
		t.Fatalf("encrypted value did not match/decrypt (stored len %d)", len(stored))
	}
	if matchExtractionCode("ABCDEFGHIJKLMNOQ", stored) {
		t.Fatal("wrong code matched encrypted value")
	}
	// The service's store path must pick the encrypted format and stay in width.
	viaStore, err := (&ShareService{}).storeExtractionCode(code)
	if err != nil {
		t.Fatalf("storeExtractionCode: %v", err)
	}
	if !strings.HasPrefix(viaStore, encCodePrefix) || len(viaStore) != 66 {
		t.Fatalf("storeExtractionCode stored %d chars with prefix %q, want encrypted 66", len(viaStore), viaStore[:min(7, len(viaStore))])
	}
	if !matchExtractionCode(code, viaStore) {
		t.Fatal("storeExtractionCode value did not match")
	}
}

// TestStoreExtractionCodeFallbackUsesPBKDF2WhenKeyUnavailable pins the path
// that crashed on MySQL (Error 1406): no/invalid encryption key must store a
// 69-char p1: PBKDF2 value that fits the widened column and still verifies.
func TestStoreExtractionCodeFallbackUsesPBKDF2WhenKeyUnavailable(t *testing.T) {
	resetExtractionCipherForTest()
	t.Cleanup(resetExtractionCipherForTest)
	t.Setenv("SECURITY__API_KEY_ENCRYPTION_KEY", "")
	t.Setenv("SECURITY__API_KEY_ENCRYPTION_KEY_FILE", "")
	if encryptionAvailable() {
		t.Fatal("encryption must be unavailable when no key is configured")
	}
	for _, code := range []string{"ABC", "ABCDEFGHIJKLMNOP"} {
		stored, err := (&ShareService{}).storeExtractionCode(code)
		if err != nil {
			t.Fatalf("storeExtractionCode(%q): %v", code, err)
		}
		if !strings.HasPrefix(stored, pbkdf2Prefix) || len(stored) != 69 {
			t.Fatalf("fallback stored len = %d (prefix %q), want 69-char p1: value", len(stored), stored[:min(3, len(stored))])
		}
		if len(stored) > extractionCodeSchemaWidth {
			t.Fatalf("fallback stored length %d exceeds varchar(%d)", len(stored), extractionCodeSchemaWidth)
		}
		if !matchExtractionCode(code, stored) {
			t.Fatalf("fallback stored value for %q did not verify", code)
		}
	}
}
