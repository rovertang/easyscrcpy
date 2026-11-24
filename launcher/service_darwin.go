//go:build darwin

package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

const (
	macServiceLabel = "com.easyscrcpy.launcher"
	macServiceFile  = "com.easyscrcpy.launcher.plist"
)

func serviceDescribe() string {
	return "LaunchAgent（登录后自动启动）"
}

func macPlistPath() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, "Library", "LaunchAgents", macServiceFile), nil
}

func macServiceTarget() string {
	return fmt.Sprintf("gui/%d/%s", os.Getuid(), macServiceLabel)
}

func launchctl(args ...string) (string, error) {
	cmd := exec.Command("launchctl", args...)
	out, err := cmd.CombinedOutput()
	return strings.TrimSpace(string(out)), err
}

func xmlEscape(value string) string {
	replacer := strings.NewReplacer(
		"&", "&amp;",
		"<", "&lt;",
		">", "&gt;",
		"\"", "&quot;",
	)
	return replacer.Replace(value)
}

func serviceInstall(lay layout) error {
	exe, err := launcherExePath()
	if err != nil {
		return err
	}
	plistPath, err := macPlistPath()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(plistPath), 0o755); err != nil {
		return fmt.Errorf("无法创建 LaunchAgents 目录：%w", err)
	}
	if err := os.MkdirAll(lay.LogDir, 0o755); err != nil {
		return fmt.Errorf("无法创建日志目录：%w", err)
	}

	plist := fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>%s</string>
  <key>ProgramArguments</key>
  <array>
    <string>%s</string>
    <string>--start</string>
    <string>--no-browser</string>
  </array>
  <key>WorkingDirectory</key><string>%s</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>%s</string>
  <key>StandardErrorPath</key><string>%s</string>
</dict>
</plist>
`, macServiceLabel, xmlEscape(exe), xmlEscape(lay.ExeDir),
		xmlEscape(filepath.Join(lay.LogDir, "launchd.out.log")),
		xmlEscape(filepath.Join(lay.LogDir, "launchd.err.log")))

	if err := os.WriteFile(plistPath, []byte(plist), 0o644); err != nil {
		return fmt.Errorf("无法写入 %s：%w", plistPath, err)
	}

	launchctl("bootout", macServiceTarget())
	if out, err := launchctl("bootstrap", fmt.Sprintf("gui/%d", os.Getuid()), plistPath); err != nil {
		return fmt.Errorf("launchctl bootstrap 失败：%v\n%s", err, out)
	}
	launchctl("enable", macServiceTarget())
	launchctl("kickstart", "-k", macServiceTarget())
	return nil
}

func serviceUninstall(lay layout) error {
	plistPath, err := macPlistPath()
	if err != nil {
		return err
	}
	launchctl("bootout", macServiceTarget())
	if err := os.Remove(plistPath); err != nil && !os.IsNotExist(err) {
		return fmt.Errorf("无法删除 %s：%w", plistPath, err)
	}
	return nil
}

// serviceStop 用 bootout 从当前用户会话卸载：KeepAlive 不会再把它拉起来。
// plist 保留在 LaunchAgents 里，serviceRestart 会重新 bootstrap。
func serviceStop(lay layout) error {
	launchctl("bootout", macServiceTarget())
	return nil
}

func serviceRestart(lay layout) error {
	plistPath, err := macPlistPath()
	if err != nil {
		return err
	}
	if !fileExists(plistPath) {
		return fmt.Errorf("LaunchAgent 配置不存在：%s", plistPath)
	}
	launchctl("bootout", macServiceTarget())
	if out, err := launchctl("bootstrap", fmt.Sprintf("gui/%d", os.Getuid()), plistPath); err != nil {
		return fmt.Errorf("launchctl bootstrap 失败：%v\n%s", err, out)
	}
	launchctl("kickstart", "-k", macServiceTarget())
	return nil
}

func serviceInstalled() bool {
	plistPath, err := macPlistPath()
	if err != nil {
		return false
	}
	return fileExists(plistPath)
}

func serviceActive(lay layout) bool {
	out, err := launchctl("print", macServiceTarget())
	return err == nil && out != ""
}

func serviceStatus(lay layout) {
	plistPath, _ := macPlistPath()
	if !fileExists(plistPath) {
		fmt.Printf("服务: 未安装（%s）\n", serviceDescribe())
		fmt.Printf("可执行 `launcher --install-service` 安装。\n")
		return
	}
	state := "未运行"
	if serviceActive(lay) {
		state = "运行中"
	}
	fmt.Printf("服务: %s（%s）\n", serviceDescribe(), state)
	fmt.Printf("配置: %s\n", plistPath)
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
