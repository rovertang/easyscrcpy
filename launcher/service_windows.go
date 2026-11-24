//go:build windows

package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

const winTaskName = "EasyScrcpy"

func serviceDescribe() string {
	return "Windows 计划任务（登录时启动）"
}

func serviceVBS(lay layout) string {
	return filepath.Join(lay.DataDir, "easyscrcpy-service.vbs")
}

func schtasks(args ...string) (string, error) {
	cmd := exec.Command("schtasks", args...)
	setProcAttr(cmd)
	out, err := cmd.CombinedOutput()
	return strings.TrimSpace(string(out)), err
}

func serviceInstall(lay layout) error {
	exe, err := launcherExePath()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(lay.LogDir, 0o755); err != nil {
		return fmt.Errorf("无法创建日志目录：%w", err)
	}

	// 用 VBS 以隐藏窗口启动，避免计划任务在桌面弹出控制台。
	escaped := strings.ReplaceAll(exe, `"`, `""`)
	script := "Set sh = CreateObject(\"WScript.Shell\")\r\n" +
		"sh.Run \"\"\"" + escaped + "\"\" --start --no-browser\", 0, False\r\n"
	vbs := serviceVBS(lay)
	if err := os.WriteFile(vbs, []byte(script), 0o644); err != nil {
		return fmt.Errorf("无法写入启动脚本：%w", err)
	}

	taskAction := fmt.Sprintf(`wscript.exe "%s"`, vbs)
	if out, err := schtasks("/Create", "/TN", winTaskName, "/TR", taskAction,
		"/SC", "ONLOGON", "/RL", "LIMITED", "/F"); err != nil {
		return fmt.Errorf("创建计划任务失败：%v\n%s", err, out)
	}
	if out, err := schtasks("/Run", "/TN", winTaskName); err != nil {
		return fmt.Errorf("启动计划任务失败：%v\n%s", err, out)
	}
	return nil
}

func serviceUninstall(lay layout) error {
	schtasks("/Delete", "/TN", winTaskName, "/F")
	_ = os.Remove(serviceVBS(lay))
	return nil
}

func serviceStop(lay layout) error {
	schtasks("/End", "/TN", winTaskName)
	if rec, ok := readPID(lay); ok && processAlive(rec.PID) {
		terminatePID(rec.PID)
		removePID(lay)
	}
	return nil
}

func serviceRestart(lay layout) error {
	schtasks("/End", "/TN", winTaskName)
	if rec, ok := readPID(lay); ok && processAlive(rec.PID) {
		terminatePID(rec.PID)
		removePID(lay)
	}
	if out, err := schtasks("/Run", "/TN", winTaskName); err != nil {
		return fmt.Errorf("启动计划任务失败：%v\n%s", err, out)
	}
	return nil
}

func serviceInstalled() bool {
	_, err := schtasks("/Query", "/TN", winTaskName)
	return err == nil
}

func serviceActive(lay layout) bool {
	if rec, ok := readPID(lay); ok && rec.Port > 0 && processAlive(rec.PID) && isRunning(rec.Port) {
		return true
	}
	return false
}

func serviceStatus(lay layout) {
	if !serviceInstalled() {
		fmt.Printf("服务: 未安装（%s）\n", serviceDescribe())
		fmt.Printf("可执行 `launcher --install-service` 安装。\n")
		return
	}
	state := "未运行"
	if serviceActive(lay) {
		state = "运行中"
	}
	fmt.Printf("服务: %s（已安装，%s）\n", serviceDescribe(), state)
	fmt.Println("说明: 计划任务在用户登录后启动；停止/卸载不会删除 data/。")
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
