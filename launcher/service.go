package main

import (
	"fmt"
	"os"
	"path/filepath"
	"time"
)

// 开机服务的公共逻辑。具体实现按平台拆分：
//   service_linux.go   systemd 用户服务
//   service_darwin.go  LaunchAgent（登录后启动）
//   service_windows.go 计划任务（登录时启动）
//   service_other.go   不支持的平台

const serviceWait = 25 * time.Second

func launcherExePath() (string, error) {
	exe, err := os.Executable()
	if err != nil {
		return "", fmt.Errorf("无法定位启动器：%w", err)
	}
	exe, err = filepath.Abs(exe)
	if err != nil {
		return "", fmt.Errorf("无法解析启动器路径：%w", err)
	}
	return exe, nil
}

// waitServiceReady 等待服务写出 data/launcher.pid 并且端口可访问。
func waitServiceReady(lay layout) (int, bool) {
	deadline := time.Now().Add(serviceWait)
	for time.Now().Before(deadline) {
		if rec, ok := readPID(lay); ok && rec.Port > 0 && isRunning(rec.Port) {
			return rec.Port, true
		}
		time.Sleep(200 * time.Millisecond)
	}
	return 0, false
}

func installServiceCommand(cfg config, lay layout) {
	if !lay.Packaged {
		fmt.Println("提示：当前是开发布局，开机服务会使用系统的 node / adb 与当前目录。")
	}
	fmt.Printf("正在安装 %s…\n", serviceDescribe())
	if err := serviceInstall(lay); err != nil {
		fmt.Fprintln(os.Stderr, "安装服务失败："+err.Error())
		exitPause(1)
	}
	port, ok := waitServiceReady(lay)
	if !ok {
		fmt.Println("服务已安装，但 25 秒内没有就绪；请查看日志：", lay.LogDir)
		fmt.Println("可执行 `launcher --service-status` 检查。")
		return
	}
	fmt.Printf("✔ 已安装并启动（端口 %d）\n", port)
	printURLs(port, cfg.LAN)
	printAccess(cfg)
	fmt.Printf("  数据目录: %s\n", lay.DataDir)
	fmt.Println("  提示: 卸载服务不会删除 data/ 里的证书、配置和日志。")
}

func uninstallServiceCommand(cfg config, lay layout) {
	fmt.Printf("正在卸载 %s…\n", serviceDescribe())
	if err := serviceUninstall(lay); err != nil {
		fmt.Fprintln(os.Stderr, "卸载服务失败："+err.Error())
		exitPause(1)
	}
	// 兜底：停掉可能残留的 node 进程（Windows 计划任务 / 异常退出时有用）。
	if rec, ok := readPID(lay); ok && processAlive(rec.PID) {
		terminatePID(rec.PID)
		removePID(lay)
	}
	fmt.Println("服务已卸载；data/ 已保留。")
}

func serviceStatusCommand(cfg config, lay layout) {
	serviceStatus(lay)
	fmt.Println()
	statusCommand(cfg, lay)
}

func stopServiceCommand(cfg config, lay layout) {
	if !serviceInstalled() {
		fmt.Println("开机服务未安装。")
		return
	}
	if err := serviceStop(lay); err != nil {
		fmt.Fprintln(os.Stderr, "停止服务失败："+err.Error())
		exitPause(1)
	}
	fmt.Println("已停止开机服务。")
}

func restartServiceCommand(cfg config, lay layout) {
	if !serviceInstalled() {
		fmt.Println("开机服务未安装，请先执行 `launcher --install-service`。")
		return
	}
	fmt.Println("正在重启服务…")
	if err := serviceRestart(lay); err != nil {
		fmt.Fprintln(os.Stderr, "重启服务失败："+err.Error())
		exitPause(1)
	}
	port, ok := waitServiceReady(lay)
	if !ok {
		fmt.Println("服务已重启，但 25 秒内没有就绪；请查看日志：", lay.LogDir)
		return
	}
	fmt.Printf("✔ 服务已重启（端口 %d）\n", port)
	printURLs(port, cfg.LAN)
}
