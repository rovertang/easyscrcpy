package main

import (
	"fmt"
	"os/exec"
	"runtime"
)

// openBrowser 交给系统默认浏览器打开 URL。
// 不用第三方依赖，也不等待浏览器退出。
func openBrowser(url string) error {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		// rundll32 不会像 cmd /c start 那样闪一个控制台窗口。
		cmd = exec.Command("rundll32", "url.dll,FileProtocolHandler", url)
	case "darwin":
		cmd = exec.Command("open", url)
	default:
		candidates := [][]string{
			{"xdg-open", url},
			{"gio", "open", url},
			{"sensible-browser", url},
			{"x-www-browser", url},
		}
		for _, candidate := range candidates {
			if _, err := exec.LookPath(candidate[0]); err == nil {
				cmd = exec.Command(candidate[0], candidate[1:]...)
				break
			}
		}
		if cmd == nil {
			return fmt.Errorf("找不到可用的浏览器打开命令（xdg-open / gio）")
		}
	}
	return cmd.Start()
}
