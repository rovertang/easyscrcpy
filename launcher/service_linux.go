//go:build linux

package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

const linuxServiceName = "easy-scrcpy.service"

func serviceDescribe() string {
	return "systemd 用户服务 " + linuxServiceName
}

func serviceUnitPath() (string, error) {
	dir, err := os.UserConfigDir()
	if err != nil {
		return "", fmt.Errorf("无法定位用户配置目录：%w", err)
	}
	return filepath.Join(dir, "systemd", "user", linuxServiceName), nil
}

// serviceEnv 补上用户级 systemd 需要的 XDG_RUNTIME_DIR（SSH 环境下常常没有）。
func serviceEnv() []string {
	env := os.Environ()
	if os.Getenv("XDG_RUNTIME_DIR") == "" {
		env = append(env, fmt.Sprintf("XDG_RUNTIME_DIR=/run/user/%d", os.Getuid()))
	}
	return env
}

func systemctlUser(args ...string) (string, error) {
	cmd := exec.Command("systemctl", append([]string{"--user"}, args...)...)
	cmd.Env = serviceEnv()
	out, err := cmd.CombinedOutput()
	return strings.TrimSpace(string(out)), err
}

func systemctlUserOK(args ...string) bool {
	_, err := systemctlUser(args...)
	return err == nil
}

// systemdEnvLines 保留部署相关的环境变量，写进 unit，供服务进程继承。
func systemdEnvLines() string {
	keys := []string{
		"SCRCPY_PUBLIC_HTTPS_URL",
		"SCRCPY_ALLOWED_HOSTS",
		"SCRCPY_TLS_HOSTS",
		"SCRCPY_SESSION_HOURS",
		"SCRCPY_TITLE",
	}
	var lines strings.Builder
	for _, key := range keys {
		value := os.Getenv(key)
		if value == "" {
			continue
		}
		lines.WriteString(fmt.Sprintf("Environment=%q\n", key+"="+value))
	}
	return lines.String()
}

func serviceInstall(lay layout) error {
	exe, err := launcherExePath()
	if err != nil {
		return err
	}
	unitPath, err := serviceUnitPath()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(unitPath), 0o755); err != nil {
		return fmt.Errorf("无法创建 systemd 用户目录：%w", err)
	}
	if err := os.MkdirAll(lay.LogDir, 0o755); err != nil {
		return fmt.Errorf("无法创建日志目录：%w", err)
	}

	execStart := strings.ReplaceAll(exe, "%", "%%")
	unit := fmt.Sprintf(`[Unit]
Description=易镜 EasyScrcpy
Documentation=file://%s
After=network.target

[Service]
Type=simple
WorkingDirectory=%s
ExecStart="%s" --start --no-browser
Restart=always
RestartSec=3
KillMode=mixed
TimeoutStopSec=10
%s
[Install]
WantedBy=default.target
`, lay.ExeDir, lay.ExeDir, execStart, systemdEnvLines())

	if err := os.WriteFile(unitPath, []byte(unit), 0o644); err != nil {
		return fmt.Errorf("无法写入 %s：%w", unitPath, err)
	}
	if _, err := systemctlUser("daemon-reload"); err != nil {
		return fmt.Errorf("systemctl --user daemon-reload 失败：%w", err)
	}
	if _, err := systemctlUser("enable", linuxServiceName); err != nil {
		return fmt.Errorf("设置开机启动失败：%w", err)
	}
	if _, err := systemctlUser("restart", linuxServiceName); err != nil {
		return fmt.Errorf("启动服务失败：%w", err)
	}
	printLingerHint()
	return nil
}

func printLingerHint() {
	user := os.Getenv("USER")
	if user == "" {
		user = fmt.Sprintf("%d", os.Getuid())
	}
	cmd := exec.Command("loginctl", "show-user", user, "-p", "Linger")
	cmd.Env = serviceEnv()
	out, err := cmd.CombinedOutput()
	if err == nil && strings.Contains(string(out), "Linger=no") {
		fmt.Printf("提示：如需未登录也能开机启动，执行：loginctl enable-linger %s\n", user)
	}
}

func serviceUninstall(lay layout) error {
	unitPath, err := serviceUnitPath()
	if err != nil {
		return err
	}
	systemctlUser("disable", "--now", linuxServiceName)
	if err := os.Remove(unitPath); err != nil && !os.IsNotExist(err) {
		return fmt.Errorf("无法删除 %s：%w", unitPath, err)
	}
	systemctlUser("daemon-reload")
	systemctlUser("reset-failed", linuxServiceName)
	return nil
}

func serviceStop(lay layout) error {
	_, err := systemctlUser("stop", linuxServiceName)
	return err
}

func serviceRestart(lay layout) error {
	_, err := systemctlUser("restart", linuxServiceName)
	return err
}

func serviceInstalled() bool {
	unitPath, err := serviceUnitPath()
	if err != nil {
		return false
	}
	return fileExists(unitPath)
}

func serviceActive(lay layout) bool {
	return systemctlUserOK("is-active", "--quiet", linuxServiceName)
}

func serviceStatus(lay layout) {
	unitPath, _ := serviceUnitPath()
	if !fileExists(unitPath) {
		fmt.Printf("服务: 未安装（%s）\n", serviceDescribe())
		fmt.Printf("可执行 `launcher --install-service` 安装。\n")
		return
	}
	state := "未运行"
	if serviceActive(lay) {
		state = "运行中"
	}
	enabled := "未设置开机启动"
	if systemctlUserOK("is-enabled", "--quiet", linuxServiceName) {
		enabled = "已设置开机启动"
	}
	fmt.Printf("服务: %s（%s，%s）\n", serviceDescribe(), enabled, state)
	fmt.Printf("单元: %s\n", unitPath)
	if pid, err := systemctlUser("show", "-p", "MainPID", "--value", linuxServiceName); err == nil && pid != "" && pid != "0" {
		fmt.Printf("主进程: %s\n", pid)
	}
}

func serviceSummary(lay layout) string {
	if !serviceInstalled() {
		return "未安装"
	}
	if serviceActive(lay) {
		return "已安装，运行中"
	}
	return "已安装，未运行"
}
