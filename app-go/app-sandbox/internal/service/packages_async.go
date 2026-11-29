package service

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"time"

	"app-sandbox/internal/model"
)

// execBuilderLong runs a builder command that may take minutes (pip resolve /
// install) WITHOUT holding one execd SSE stream open. Long-lived streams in the
// current OpenSandbox/execd deployment end early with
// "execd stream ended without execution_complete" while pip is still
// downloading; the sandbox itself keeps working and background processes
// survive the shell session, so:
//   - start the command detached, redirecting output + exit code to files;
//   - poll a short command until the exit file appears;
//   - append the captured tail to the build log and map a non-zero exit to a
//     readable job failure.
//
// Short post-steps (pip list / du / RECORD) stay on the synchronous helper.
func (s *PackageService) execBuilderLong(ctx context.Context, build *model.SandboxPackageBuild, sandboxID, command string, timeout time.Duration, label string) bool {
	s.appendLog(ctx, build, label+": "+redactCommand(command, s.cfg.Packages.PipIndexURL))
	base := fmt.Sprintf("/tmp/mb-job-%d", s.now().UnixNano())
	logPath := base + ".log"
	exitPath := base + ".exit"
	pidPath := base + ".pid"
	qLog, qExit, qPid := shellQuotePath(logPath), shellQuotePath(exitPath), shellQuotePath(pidPath)

	wrapped := command + "; echo $? > " + qExit
	start := "rm -f " + qLog + " " + qExit + " " + qPid + "; nohup sh -c " + shellQuotePath(wrapped) +
		" > " + qLog + " 2>&1 & echo $! > " + qPid
	if result, err := s.execBuilder(ctx, sandboxID, start, 30*time.Second); err != nil || result.ExitCode != 0 {
		detail := "启动失败"
		if err != nil {
			detail += ": " + err.Error()
		} else {
			detail += fmt.Sprintf("（exit %d）", result.ExitCode)
		}
		s.fail(ctx, build, label+detail)
		return false
	}

	poll := "if [ -f " + qExit + " ]; then tail -c 16000 " + qLog + " 2>/dev/null; " +
		"printf '\n__EXIT__%s\n' \"$(cat " + qExit + ")\"; else printf '__RUNNING__\n'; fi"
	kill := "if [ -f " + qPid + " ]; then kill -TERM \"$(cat " + qPid + ")\" 2>/dev/null || true; fi"

	deadline := time.Now().Add(timeout)
	pollErrors := 0
	for {
		if err := ctx.Err(); err != nil {
			_, _ = s.execBuilder(context.WithoutCancel(ctx), sandboxID, kill, 10*time.Second)
			s.fail(ctx, build, label+"已取消")
			return false
		}
		if time.Now().After(deadline) {
			_, _ = s.execBuilder(context.WithoutCancel(ctx), sandboxID, kill, 10*time.Second)
			s.fail(ctx, build, label+"超时（"+timeout.String()+"），已终止后台进程")
			return false
		}
		select {
		case <-ctx.Done():
			continue
		case <-time.After(1500 * time.Millisecond):
		}
		result, err := s.execBuilder(ctx, sandboxID, poll, 20*time.Second)
		if err != nil {
			pollErrors++
			if pollErrors >= 5 {
				s.fail(ctx, build, label+"轮询失败: "+err.Error())
				return false
			}
			continue
		}
		pollErrors = 0
		out := result.Stdout
		if strings.Contains(out, "__RUNNING__") {
			continue
		}
		idx := strings.LastIndex(out, "__EXIT__")
		if idx < 0 {
			continue
		}
		logPart := strings.TrimSpace(out[:idx])
		if logPart != "" {
			s.appendLog(ctx, build, s.redactLog(truncateText(logPart, 16<<10)))
		}
		code, convErr := strconv.Atoi(strings.TrimSpace(out[idx+len("__EXIT__"):]))
		if convErr != nil {
			s.fail(ctx, build, label+"退出码解析失败: "+strings.TrimSpace(out[idx+len("__EXIT__"):]))
			return false
		}
		if code != 0 {
			msg := fmt.Sprintf("%s失败（exit %d），详见构建日志", label, code)
			lower := strings.ToLower(logPart)
			if strings.Contains(lower, "ssl") || strings.Contains(lower, "proxy") || strings.Contains(lower, "certificate") {
				msg += "；包源 TLS/代理不可达，请检查沙箱出口网络或 Docker Desktop 代理设置"
			}
			s.fail(ctx, build, msg)
			return false
		}
		return true
	}
}
