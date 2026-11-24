package main

import (
	"bufio"
	"crypto/rand"
	"fmt"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
)

var stdinReader = bufio.NewReader(os.Stdin)

func readLine(prompt string) string {
	fmt.Print(prompt)
	line, _ := stdinReader.ReadString('\n')
	return strings.TrimSpace(line)
}

func runForeground(cfg config, lay layout) {
	srv := newServerProc(lay, cfg)
	if err := srv.start(true); err != nil {
		fmt.Fprintln(os.Stderr, "启动失败："+err.Error())
		exitPause(1)
	}

	fmt.Println()
	fmt.Println("✔ 投屏服务已启动")
	printURLs(srv.currentPort(), cfg.LAN)
	printAccess(cfg)
	fmt.Printf("  日志:   %s\n", srv.logFile())
	if cfg.OpenBrowser {
		if err := openBrowser(srv.localURL()); err != nil {
			fmt.Printf("  ⚠ 无法自动打开浏览器：%v\n", err)
		}
	}
	fmt.Println("\n按 Ctrl+C 停止服务。")

	signals := make(chan os.Signal, 1)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
	select {
	case <-signals:
		fmt.Println("\n正在停止…")
	case <-srv.exited:
		fmt.Println("\n服务进程已退出。")
	}
	srv.stop()
	fmt.Println("已停止。")
}

func runMenu(cfg config, saved config, lay layout) {
	srv := newServerProc(lay, cfg)
	defer srv.stop()

	signals := make(chan os.Signal, 1)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
	go func() {
		<-signals
		srv.stop()
		fmt.Println("\n已停止服务，退出。")
		os.Exit(0)
	}()

	for {
		running := srv.isRunningNow() && isRunning(srv.currentPort())
		external := !running && isRunning(cfg.Port)
		port := cfg.Port
		if running {
			port = srv.currentPort()
		}

		fmt.Println()
		fmt.Println("────────────────────────────────────────────────────────")
		fmt.Printf(" 易镜  v%s\n", version)
		switch {
		case running:
			fmt.Printf(" 状态: 运行中（端口 %d）\n", port)
		case external:
			if serviceActive(lay) {
				fmt.Printf(" 状态: 运行中（开机服务，端口 %d）\n", port)
			} else {
				fmt.Printf(" 状态: 端口 %d 上已有服务在运行（不是本启动器启动）\n", port)
			}
		default:
			fmt.Println(" 状态: 未启动")
		}
		fmt.Printf(" 局域网: %s    自动打开浏览器: %s\n", onOff(cfg.LAN), onOff(cfg.OpenBrowser))
		fmt.Printf(" 访问口令: %s    只读模式: %s\n", authState(cfg.Password), onOff(cfg.ReadOnly))
		fmt.Printf(" 数据目录: %s\n", lay.DataDir)
		fmt.Printf(" 开机服务: %s\n", serviceSummary(lay))
		fmt.Println("────────────────────────────────────────────────────────")
		fmt.Println(" 1) 启动投屏")
		fmt.Println(" 2) 打开浏览器")
		fmt.Printf(" 3) 允许局域网访问: %s\n", onOff(cfg.LAN))
		fmt.Printf(" 4) 自动打开浏览器: %s\n", onOff(cfg.OpenBrowser))
		fmt.Printf(" 5) 修改端口（当前 %d）\n", port)
		fmt.Println(" 6) 查看最近日志")
		fmt.Println(" 7) 停止服务")
		fmt.Println(" 8) 检查手机连接（adb devices）")
		fmt.Printf(" 9) 访问口令: %s\n", authState(cfg.Password))
		fmt.Printf(" 10) 只读模式: %s\n", onOff(cfg.ReadOnly))
		fmt.Println(" 11) 安装为开机服务")
		fmt.Println(" 12) 卸载开机服务")
		fmt.Println(" 13) 查看服务状态")
		fmt.Println(" 14) 重启服务")
		fmt.Println(" 0) 退出")
		choice := readLine(" 请选择: ")

		switch choice {
		case "1":
			if running || external {
				openLocal(srv, port)
				continue
			}
			if err := startServer(srv, cfg); err != nil {
				fmt.Println("启动失败：" + err.Error())
				fmt.Println("可以先选择 8 检查 adb 与手机连接。")
				continue
			}
			afterStart(srv, cfg)

		case "2":
			if !isRunning(port) {
				fmt.Println("服务还没启动，请先选择 1。")
				continue
			}
			openLocal(srv, port)

		case "3":
			cfg.LAN = !cfg.LAN
			saved.LAN = cfg.LAN
			if err := saveConfig(lay, saved); err != nil {
				fmt.Printf("保存配置失败：%v\n", err)
			}
			if running {
				fmt.Println("正在按新的局域网设置重启服务…")
				if err := restartServer(srv, cfg); err != nil {
					fmt.Println("重启失败：" + err.Error())
					continue
				}
				afterStart(srv, cfg)
			} else {
				fmt.Printf("已切换为：%s\n", onOff(cfg.LAN))
				applyConfigToService(lay, cfg)
			}

		case "4":
			cfg.OpenBrowser = !cfg.OpenBrowser
			saved.OpenBrowser = cfg.OpenBrowser
			if err := saveConfig(lay, saved); err != nil {
				fmt.Printf("保存配置失败：%v\n", err)
			}
			fmt.Printf("自动打开浏览器：%s\n", onOff(cfg.OpenBrowser))

		case "5":
			value := readLine(" 输入新端口（1-65535）: ")
			portNum, err := strconv.Atoi(value)
			if err != nil || portNum < 1 || portNum > 65535 {
				fmt.Println("端口不合法。")
				continue
			}
			cfg.Port = portNum
			saved.Port = portNum
			if err := saveConfig(lay, saved); err != nil {
				fmt.Printf("保存配置失败：%v\n", err)
			}
			if running {
				fmt.Println("正在按新端口重启服务…")
				if err := restartServer(srv, cfg); err != nil {
					fmt.Println("重启失败：" + err.Error())
					continue
				}
				afterStart(srv, cfg)
			} else {
				fmt.Printf("端口已改为 %d\n", cfg.Port)
				applyConfigToService(lay, cfg)
			}

		case "6":
			fmt.Println()
			fmt.Printf("日志文件: %s\n", srv.logFile())
			fmt.Println("──────── 最近 40 行 ────────")
			fmt.Println(srv.logTail(40))
			fmt.Println("────────────────────────────")
			readLine("按回车返回菜单…")

		case "8":
			doctorCommand(lay)
			readLine("按回车返回菜单…")

		case "9":
			if cfg.Password != "" {
				cfg.Password = ""
				saved.Password = ""
				fmt.Println("访问口令已关闭，局域网内任何人都可以访问。")
			} else {
				value := readLine(" 输入访问口令（4 位以上；留空 = 随机生成；输入 - 取消）: ")
				if value == "-" {
					continue
				}
				generated := false
				if value == "" {
					value = randomPassword(6)
					generated = true
				}
				if len(value) < 4 {
					fmt.Println("口令至少 4 位。")
					continue
				}
				cfg.Password = value
				saved.Password = value
				if generated {
					fmt.Printf("已生成访问口令：%s\n请记下它；忘记后只能在这里重新设置。\n", value)
				} else {
					fmt.Println("访问口令已开启。")
				}
			}
			if err := saveConfig(lay, saved); err != nil {
				fmt.Printf("保存配置失败：%v\n", err)
			}
			if running {
				fmt.Println("正在按新的访问设置重启服务…")
				if err := restartServer(srv, cfg); err != nil {
					fmt.Println("重启失败：" + err.Error())
					continue
				}
				afterStart(srv, cfg)
			} else {
				applyConfigToService(lay, cfg)
			}

		case "10":
			cfg.ReadOnly = !cfg.ReadOnly
			saved.ReadOnly = cfg.ReadOnly
			if err := saveConfig(lay, saved); err != nil {
				fmt.Printf("保存配置失败：%v\n", err)
			}
			fmt.Printf("只读模式：%s\n", onOff(cfg.ReadOnly))
			if running {
				fmt.Println("正在按新的访问设置重启服务…")
				if err := restartServer(srv, cfg); err != nil {
					fmt.Println("重启失败：" + err.Error())
					continue
				}
				afterStart(srv, cfg)
			} else {
				applyConfigToService(lay, cfg)
			}

		case "7":
			if running {
				srv.stop()
				fmt.Println("已停止。")
			} else if serviceActive(lay) {
				if err := serviceStop(lay); err != nil {
					fmt.Println("停止开机服务失败：" + err.Error())
				} else {
					fmt.Println("已停止开机服务。")
				}
			} else if rec, ok := readPID(lay); ok && processAlive(rec.PID) {
				terminatePID(rec.PID)
				removePID(lay)
				fmt.Println("已停止外部服务。")
			} else if external {
				fmt.Println("该服务不是本启动器启动的，请手动结束对应进程。")
			} else {
				fmt.Println("服务本来就没有运行。")
			}

		case "11":
			if running {
				srv.stop()
				fmt.Println("已先停止菜单里启动的服务。")
			}
			installServiceCommand(cfg, lay)
			readLine("按回车返回菜单…")

		case "12":
			uninstallServiceCommand(cfg, lay)
			readLine("按回车返回菜单…")

		case "13":
			serviceStatusCommand(cfg, lay)
			readLine("按回车返回菜单…")

		case "14":
			restartServiceCommand(cfg, lay)
			readLine("按回车返回菜单…")

		case "0", "q", "quit", "exit":
			if running {
				srv.stop()
			}
			if isInteractive() {
				readLine("\n按回车退出…")
			}
			return

		case "":
			continue

		default:
			fmt.Println("没有这个选项。")
		}
	}
}

// applyConfigToService 在开机服务运行时，让配置改动立即生效。
func applyConfigToService(lay layout, cfg config) {
	if !serviceActive(lay) {
		return
	}
	fmt.Println("正在重启开机服务以应用新设置…")
	if err := serviceRestart(lay); err != nil {
		fmt.Println("重启开机服务失败：" + err.Error())
		return
	}
	if port, ok := waitServiceReady(lay); ok {
		printURLs(port, cfg.LAN)
		printAccess(cfg)
	} else {
		fmt.Println("服务已重启，但尚未就绪；查看日志：", lay.LogDir)
	}
}

func startServer(srv *serverProc, cfg config) error {
	srv.updateConfig(cfg)
	return srv.start(false)
}

func restartServer(srv *serverProc, cfg config) error {
	srv.stop()
	srv.updateConfig(cfg)
	return srv.start(false)
}

func afterStart(srv *serverProc, cfg config) {
	srv.updateConfig(cfg)
	fmt.Println()
	fmt.Printf("✔ 服务已启动（PID %d，端口 %d）\n", srv.cmd.Process.Pid, srv.currentPort())
	printURLs(srv.currentPort(), cfg.LAN)
	printAccess(cfg)
	fmt.Printf("  日志: %s\n", srv.logFile())
	if cfg.OpenBrowser {
		if err := openBrowser(srv.localURL()); err != nil {
			fmt.Printf("  ⚠ 无法自动打开浏览器：%v\n", err)
		}
	}
	fmt.Println("  提示: 手机需开启 USB 调试，并在手机弹窗中允许调试。")
}

func openLocal(srv *serverProc, port int) {
	url := fmt.Sprintf("http://127.0.0.1:%d/", port)
	fmt.Printf("正在打开 %s\n", url)
	if err := openBrowser(url); err != nil {
		fmt.Printf("无法自动打开浏览器：%v\n", err)
	}
}

func onOff(v bool) string {
	if v {
		return "开"
	}
	return "关"
}

func printAccess(cfg config) {
	if cfg.Password != "" {
		mode := "需要访问口令"
		if cfg.ReadOnly {
			mode += " · 只读模式"
		}
		fmt.Printf("  访问: %s\n", mode)
	} else if cfg.ReadOnly {
		fmt.Println("  访问: 免口令 · 只读模式")
	}
}

func authState(password string) string {
	if password != "" {
		return "开"
	}
	return "关"
}

// randomPassword 生成便于口述的随机口令，去掉了 i/l/o/0/1 这类易混字符。
func randomPassword(n int) string {
	const alphabet = "abcdefghjkmnpqrstuvwxyz23456789"
	buf := make([]byte, n)
	if _, err := rand.Read(buf); err != nil {
		return "easy" + strconv.Itoa(os.Getpid()%10000)
	}
	for i := range buf {
		buf[i] = alphabet[int(buf[i])%len(alphabet)]
	}
	return string(buf)
}
