package main

import (
	"flag"
	"fmt"
	"os"
	"runtime"
)

// version 由构建脚本通过 -ldflags "-X main.version=..." 注入。
var version = "1.0.0-dev"

func main() {
	var (
		start        = flag.Bool("start", false, "直接启动服务并前台运行（Ctrl+C 停止）")
		lan          = flag.Bool("lan", false, "本次以局域网模式启动（不写入配置）")
		noLan        = flag.Bool("no-lan", false, "本次强制仅本机访问（不写入配置）")
		port         = flag.Int("port", 0, "本次使用指定端口（不写入配置）")
		noBrowser    = flag.Bool("no-browser", false, "本次启动后不自动打开浏览器")
		openOnly     = flag.Bool("open", false, "只打开浏览器")
		statusOnly   = flag.Bool("status", false, "查看运行状态")
		stopOnly     = flag.Bool("stop", false, "停止正在运行的服务")
		installSvc   = flag.Bool("install-service", false, "安装为开机服务（Linux systemd 用户服务 / macOS LaunchAgent / Windows 计划任务）")
		uninstallSvc = flag.Bool("uninstall-service", false, "卸载开机服务（保留 data/）")
		serviceStat  = flag.Bool("service-status", false, "查看开机服务状态")
		serviceStop  = flag.Bool("service-stop", false, "停止开机服务")
		serviceBoot  = flag.Bool("service-restart", false, "重启开机服务")
		printVer     = flag.Bool("version", false, "显示版本号")
		doctor       = flag.Bool("doctor", false, "检查 adb 与手机连接")
	)
	flag.Usage = usage
	flag.Parse()

	if *printVer {
		fmt.Printf("易镜启动器 %s\n", version)
		return
	}

	// macOS 双击 .app 时没有 TTY，菜单不可见：自动在 Terminal 里重新启动自己。
	if runtime.GOOS == "darwin" && !isInteractive() && flag.NFlag() == 0 &&
		os.Getenv("SCRCPY_LAUNCHER_TERMINAL") != "1" {
		if relaunchInTerminal() {
			return
		}
		writeLauncherError("无法自动打开终端，请在终端中运行：" + os.Args[0])
		return
	}

	lay, err := detectLayout()
	if err != nil {
		fmt.Fprintln(os.Stderr, "启动器初始化失败："+err.Error())
		exitPause(1)
	}

	savedCfg := loadConfig(lay)
	cfg := savedCfg

	if *lan && *noLan {
		fmt.Fprintln(os.Stderr, "--lan 与 --no-lan 不能同时使用")
		exitPause(2)
	}
	if *lan {
		cfg.LAN = true
	}
	if *noLan {
		cfg.LAN = false
	}
	if *port != 0 {
		if *port < 1 || *port > 65535 {
			fmt.Fprintln(os.Stderr, "端口必须在 1-65535 之间")
			exitPause(2)
		}
		cfg.Port = *port
	}
	if *noBrowser {
		cfg.OpenBrowser = false
	}

	switch {
	case *installSvc:
		installServiceCommand(cfg, lay)
	case *uninstallSvc:
		uninstallServiceCommand(cfg, lay)
	case *serviceStat:
		serviceStatusCommand(cfg, lay)
	case *serviceStop:
		stopServiceCommand(cfg, lay)
	case *serviceBoot:
		restartServiceCommand(cfg, lay)
	case *statusOnly:
		statusCommand(cfg, lay)
	case *stopOnly:
		stopCommand(cfg, lay)
	case *openOnly:
		openCommand(cfg, lay)
	case *doctor:
		doctorCommand(lay)
	case *start:
		runForeground(cfg, lay)
	default:
		runMenu(cfg, savedCfg, lay)
	}
}

func usage() {
	fmt.Fprintf(os.Stderr, `易镜启动器 %s

用法:
  直接双击或运行           打开菜单（推荐）
  launcher --start         前台启动，Ctrl+C 停止
  launcher --start --lan   以局域网模式启动
  launcher --status        查看运行状态
  launcher --stop          停止当前由启动器拉起的服务
  launcher --open          打开浏览器
  launcher --doctor        检查 adb 与手机连接

开机服务:
  launcher --install-service     安装并启动开机服务
  launcher --uninstall-service   卸载开机服务（保留 data/）
  launcher --service-status      查看开机服务状态
  launcher --service-stop        停止开机服务
  launcher --service-restart     重启开机服务

可选参数:
  --lan             本次允许局域网访问（不写入配置）
  --no-lan          本次仅本机访问（不写入配置）
  --port 8090       本次使用的端口（不写入配置）
  --no-browser      本次启动后不打开浏览器
  --version         显示版本

配置文件: data/launcher.json
日志目录: data/logs/
`, version)
}

// exitPause 在交互式控制台上等待回车，避免 Windows 双击后窗口一闪而过。
func exitPause(code int) {
	if isInteractive() {
		fmt.Print("\n按回车键退出…")
		var line string
		fmt.Scanln(&line)
	}
	os.Exit(code)
}
