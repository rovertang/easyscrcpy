package main

import (
	"fmt"
	"os"
	"os/exec"
	"strings"
)

func printURLs(port int, lan bool) {
	fmt.Printf("  本机:   http://127.0.0.1:%d/\n", port)
	if lan {
		urls := lanURLs(port)
		if len(urls) == 0 {
			fmt.Println("  局域网: 未检测到可用的局域网 IPv4 地址")
		}
		for _, url := range urls {
			fmt.Printf("  局域网: %s\n", url)
		}
		fmt.Println("  提示: 局域网首次访问会提示证书不安全，点「高级」→「继续前往」即可。")
	} else {
		fmt.Println("  局域网: 已关闭（菜单里可以打开）")
	}
}

func statusCommand(cfg config, lay layout) {
	port := cfg.Port
	if rec, ok := readPID(lay); ok && rec.Port > 0 {
		port = rec.Port
	}
	if isRunning(port) {
		fmt.Printf("状态: 运行中（端口 %d）\n", port)
		printURLs(port, cfg.LAN)
		fmt.Printf("数据目录: %s\n", lay.DataDir)
		fmt.Printf("日志目录: %s\n", lay.LogDir)
		return
	}
	if rec, ok := readPID(lay); ok && processAlive(rec.PID) {
		fmt.Printf("状态: 进程存在（PID %d），但端口 %d 没有响应，可能正在启动或已异常。\n", rec.PID, port)
		return
	}
	removePID(lay)
	fmt.Println("状态: 未运行")
}

func stopCommand(cfg config, lay layout) {
	rec, ok := readPID(lay)
	stopped := false
	if ok && processAlive(rec.PID) {
		fmt.Printf("正在停止服务（PID %d）…\n", rec.PID)
		terminatePID(rec.PID)
		stopped = true
	}
	if !stopped && isRunning(cfg.Port) {
		fmt.Println("检测到端口上有投屏服务，但它不是本启动器启动的，请手动结束该进程。")
		return
	}
	removePID(lay)
	if stopped {
		fmt.Println("已停止。")
	} else {
		fmt.Println("服务未在运行。")
	}
}

func openCommand(cfg config, lay layout) {
	port := cfg.Port
	if rec, ok := readPID(lay); ok && rec.Port > 0 {
		port = rec.Port
	}
	if !isRunning(port) {
		fmt.Println("服务未运行，请先启动。")
		return
	}
	url := fmt.Sprintf("http://127.0.0.1:%d/", port)
	fmt.Printf("正在打开 %s\n", url)
	if err := openBrowser(url); err != nil {
		fmt.Printf("无法自动打开浏览器：%v\n请手动访问上面的地址。\n", err)
		os.Exit(1)
	}
}

func doctorCommand(lay layout) {
	fmt.Printf("adb:  %s\n", lay.ADBPath)

	// 用 CombinedOutput 而不是把 os.Stdout 交给子进程：Windows 上控制台句柄
	// 在隐藏窗口/计划任务等场景下可能不可继承，导致 adb 输出被吞掉。
	versionOut, versionErr := exec.Command(lay.ADBPath, "version").CombinedOutput()
	if text := strings.TrimSpace(string(versionOut)); text != "" {
		fmt.Println(text)
	}
	if versionErr != nil {
		fmt.Printf("adb version 执行失败：%v\n", versionErr)
	}

	fmt.Println()
	fmt.Println("已连接的设备：")
	devicesOut, devicesErr := exec.Command(lay.ADBPath, "devices", "-l").CombinedOutput()
	text := strings.TrimSpace(string(devicesOut))
	if text != "" {
		fmt.Println(text)
	}
	if devicesErr != nil {
		fmt.Printf("\n执行 adb devices 失败：%v\n", devicesErr)
		return
	}
	if !adbHasDevices(text) {
		fmt.Println()
		fmt.Println("没有检测到设备。请确认：")
		fmt.Println("  1) USB 线已连接，手机已开启「开发者选项 → USB 调试」；")
		fmt.Println("  2) 手机上已点「允许 USB 调试」（或先撤销授权再重连）；")
		fmt.Println("  3) Windows 已安装手机厂商 USB 驱动；Linux 已安装 android-udev-rules；")
		fmt.Println("  4) 仍为空时可尝试先重启 adb 服务再检查。")
		fmt.Println()
		fmt.Println("手动确认（在命令提示符里执行）：")
		fmt.Printf("  \"%s\" devices -l\n", lay.ADBPath)
		fmt.Printf("  \"%s\" kill-server\n", lay.ADBPath)
		return
	}
	fmt.Println()
	fmt.Println("如果设备状态是 unauthorized，请在手机弹窗中允许 USB 调试。")
}

// adbHasDevices 判断 adb devices -l 的输出里是否有至少一台设备（含 unauthorized/offline）。
func adbHasDevices(text string) bool {
	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "List of devices") || strings.HasPrefix(line, "*") {
			continue
		}
		if len(strings.Fields(line)) >= 2 {
			return true
		}
	}
	return false
}
