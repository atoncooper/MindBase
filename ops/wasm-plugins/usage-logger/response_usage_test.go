package main

import "testing"

func TestResponseUsageStreamingSplitAndTail(t *testing.T) {
	s := &responseUsageState{streaming: true}
	s.feed([]byte("data: {\"choices\":[]}\n\ndata: {\"usage\":{\"prompt_"), false)
	s.feed([]byte("tokens\":12,\"completion_tokens\":3}}"), true)
	if !s.found || s.prompt != 12 || s.completion != 3 {
		t.Fatalf("bad usage: %+v", s)
	}
}

func TestResponseUsageJsonAndMissing(t *testing.T) {
	s := &responseUsageState{}
	s.feed([]byte(`{"usage":{"prompt_tokens":0,`), false)
	s.feed([]byte(`"completion_tokens":4}}`), true)
	if !s.found || s.prompt != 0 || s.completion != 4 {
		t.Fatalf("bad usage: %+v", s)
	}
	missing := &responseUsageState{}
	missing.feed([]byte(`{"usage":{"prompt_tokens":10}}`), true)
	if missing.found {
		t.Fatal("partial usage must not be reported as complete")
	}
}

func TestResponseUsageLimit(t *testing.T) {
	s := &responseUsageState{streaming: true}
	s.feed(make([]byte, maxUsageBuffer+1), false)
	if !s.overflow || s.found || len(s.pending) != 0 {
		t.Fatal("oversized response must be dropped safely")
	}
}
