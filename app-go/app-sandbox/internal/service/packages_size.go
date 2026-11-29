package service

import (
	"context"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"time"

	"app-sandbox/internal/model"
)

// pythonString quotes a value for embedding in generated Python source.
func pythonString(value string) string { return strconv.Quote(value) }

// measurePackageSizes sums the files listed in every installed distribution's
// dist-info/RECORD so the admin console can show a real per-package size (pip
// list only carries name/version; the layer-level du is not attributable).
// Runs in the builder sandbox (stock python; pip itself is not needed) and is
// best-effort: failures are logged and the job still activates with size 0.
func (s *PackageService) measurePackageSizes(ctx context.Context, sandboxID, mount string, build *model.SandboxPackageBuild) (map[string]int64, error) {
	script := strings.Join([]string{
		"import glob, json, os",
		"root = " + pythonString(mount),
		"out = {}",
		"for info in glob.glob(os.path.join(root, '*.dist-info')):",
		"    base = os.path.basename(info)[:-len('.dist-info')]",
		"    name, _, version = base.rpartition('-')",
		"    total = 0",
		"    try:",
		"        with open(os.path.join(info, 'RECORD'), encoding='utf-8') as fh:",
		"            for line in fh:",
		"                path = line.split(',', 1)[0].strip()",
		"                if not path:",
		"                    continue",
		"                try:",
		"                    total += os.path.getsize(os.path.join(root, path))",
		"                except OSError:",
		"                    pass",
		"    except OSError:",
		"        pass",
		"    out[name] = {'version': version, 'size_bytes': total}",
		"print(json.dumps(out))",
	}, "\n")
	command := "python3 - <<'PY'\n" + script + "\nPY"
	result, err := s.execBuilder(ctx, sandboxID, command, 60*time.Second)
	if err != nil {
		s.appendLog(ctx, build, "单包体积统计跳过: "+err.Error())
		return nil, err
	}
	if result.ExitCode != 0 {
		s.appendLog(ctx, build, fmt.Sprintf("单包体积统计跳过（exit %d）", result.ExitCode))
		return nil, fmt.Errorf("size script exit %d", result.ExitCode)
	}
	var raw map[string]struct {
		SizeBytes int64  `json:"size_bytes"`
		Version   string `json:"version"`
	}
	if err := json.Unmarshal([]byte(strings.TrimSpace(result.Stdout)), &raw); err != nil {
		s.appendLog(ctx, build, "单包体积统计跳过: "+err.Error())
		return nil, err
	}
	out := make(map[string]int64, len(raw))
	var total int64
	for name, entry := range raw {
		out[canonicalDistribution(name)] = entry.SizeBytes
		total += entry.SizeBytes
	}
	s.appendLog(ctx, build, fmt.Sprintf("单包体积统计: %d 个包，合计 %s", len(out), humanBytes(total)))
	return out, nil
}
