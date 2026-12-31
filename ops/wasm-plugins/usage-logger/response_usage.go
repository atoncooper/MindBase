package main

import (
	"bytes"
	"strings"

	"github.com/tidwall/gjson"
)

// The bounded transient buffer handles SSE lines split across arbitrary chunks;
// only extracted usage metadata is sent to the ledger.
type responseUsageState struct {
	requestID, uid, model, endpoint string
	streaming                       bool
	pending                         []byte
	overflow                        bool
	found                           bool
	prompt, completion              int64
}

const maxUsageBuffer = 2 << 20

func (s *responseUsageState) feed(chunk []byte, last bool) {
	if s.overflow {
		return
	}
	if len(s.pending)+len(chunk) > maxUsageBuffer {
		s.pending = nil
		s.overflow = true
		return
	}
	s.pending = append(s.pending, chunk...)
	if !s.streaming {
		if last {
			s.parse(s.pending)
			s.pending = nil
		}
		return
	}
	for {
		i := bytes.IndexByte(s.pending, '\n')
		if i < 0 {
			break
		}
		s.parseLine(s.pending[:i])
		s.pending = s.pending[i+1:]
	}
	if last && len(s.pending) > 0 {
		s.parseLine(s.pending)
		s.pending = nil
	}
}

func (s *responseUsageState) parseLine(line []byte) {
	text := strings.TrimSpace(string(line))
	if strings.HasPrefix(text, "data:") {
		s.parse([]byte(strings.TrimSpace(strings.TrimPrefix(text, "data:"))))
	}
}

func (s *responseUsageState) parse(body []byte) {
	if !gjson.ValidBytes(body) {
		return
	}
	input := gjson.GetBytes(body, "usage.prompt_tokens")
	output := gjson.GetBytes(body, "usage.completion_tokens")
	if !input.Exists() || !output.Exists() || input.Type != gjson.Number || output.Type != gjson.Number || input.Int() < 0 || output.Int() < 0 {
		return
	}
	s.prompt, s.completion, s.found = input.Int(), output.Int(), true
}
