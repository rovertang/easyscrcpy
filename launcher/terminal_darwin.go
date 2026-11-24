//go:build darwin

package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
)

// relaunchInTerminal 在 macOS 上从 .app/Finder 启动（没有 TTY）时，
// 让 Terminal 打开同一个可执行文件，这样菜单才看得见。
func relaunchInTerminal() bool {
	exe, err := os.Executable()
	if err != nil {
		return false
	}
	exe, _ = filepath.Abs(exe)
	root := resourceRoot(filepath.Dir(exe))

	command := fmt.Sprintf("cd %s && SCRCPY_LAUNCHER_TERMINAL=1 exec %s",
		shellQuote(root), shellQuote(exe))
	script := "tell application \"Terminal\" to do script " + strconv.Quote(command)
	if err := exec.Command("osascript", "-e", script).Run(); err == nil {
		return true
	}
	// 没有自动化权限时，生成一个 .command 脚本再让 Finder 用 Terminal 打开。
	// Terminal 执行 .command 不需要 Apple Events 权限。
	commandPath := filepath.Join(root, "data", "run-launcher.command")
	if os.MkdirAll(filepath.Dir(commandPath), 0o755) == nil {
		script := "#!/bin/sh\ncd " + shellQuote(root) + " && SCRCPY_LAUNCHER_TERMINAL=1 exec " +
			shellQuote(exe) + "\n"
		if os.WriteFile(commandPath, []byte(script), 0o755) == nil {
			_ = os.Chmod(commandPath, 0o755)
			if err := exec.Command("open", commandPath).Run(); err == nil {
				return true
			}
		}
	}

	// 最后再试一次让 Terminal 直接打开可执行文件。
	if err := exec.Command("open", "-a", "Terminal", exe).Run(); err == nil {
		return true
	}
	return false
}

func shellQuote(value string) string {
	return "'" + strings.ReplaceAll(value, "'", `'\''`) + "'"
}

func writeLauncherError(message string) {
	exe, err := os.Executable()
	if err != nil {
		return
	}
	root := resourceRoot(filepath.Dir(exe))
	dir := filepath.Join(root, "data", "logs")
	if os.MkdirAll(dir, 0o755) != nil {
		return
	}
	_ = os.WriteFile(filepath.Join(dir, "launcher-error.log"), []byte(message+"\n"), 0o644)
}
