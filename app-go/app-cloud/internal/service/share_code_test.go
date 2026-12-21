package service

import "testing"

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
