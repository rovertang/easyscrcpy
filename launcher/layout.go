package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
)

// layout 描述一次运行所需的全部路径。
// 绿色包布局：
//
//	<包根>/
//	  launcher[.exe]
//	  runtime/node[.exe]
//	  tools/adb[.exe]
//	  app/server.mjs
//	  data/...
type layout struct {
	Packaged bool
	ExeDir   string
	AppDir   string
	NodeBin  string
	ADBPath  string
	JarPath  string
	DataDir  string
	TLSDir   string
	LogDir   string
}

func exeName(base string) string {
	if runtime.GOOS == "windows" {
		return base + ".exe"
	}
	return base
}

func detectLayout() (layout, error) {
	exe, err := os.Executable()
	if err != nil {
		return layout{}, fmt.Errorf("无法定位启动器所在目录：%w", err)
	}
	exe, _ = filepath.Abs(exe)
	exeDir := filepath.Dir(exe)

	// 绿色包：launcher 旁边有 app/server.mjs。
	// macOS 的 .app 里可执行文件位于 Contents/MacOS/，资源在 .app 同级目录，
	// 所以先回退到包根目录再判断。
	root := resourceRoot(exeDir)
	packagedApp := filepath.Join(root, "app")
	if fileExists(filepath.Join(packagedApp, "server.mjs")) {
		lay := layout{
			Packaged: true,
			ExeDir:   root,
			AppDir:   packagedApp,
			NodeBin:  filepath.Join(root, "runtime", exeName("node")),
			ADBPath:  filepath.Join(root, "tools", exeName("adb")),
			JarPath:  filepath.Join(packagedApp, "vendor", "scrcpy", "scrcpy-server"),
			DataDir:  filepath.Join(root, "data"),
			TLSDir:   filepath.Join(root, "data", "tls"),
			LogDir:   filepath.Join(root, "data", "logs"),
		}
		if !fileExists(lay.NodeBin) {
			return lay, fmt.Errorf("缺少内置 Node 运行时：%s", lay.NodeBin)
		}
		if !fileExists(lay.ADBPath) {
			return lay, fmt.Errorf("缺少内置 adb：%s", lay.ADBPath)
		}
		if !fileExists(lay.JarPath) {
			return lay, fmt.Errorf("缺少 scrcpy-server：%s", lay.JarPath)
		}
		if err := os.MkdirAll(lay.LogDir, 0o755); err != nil {
			return lay, fmt.Errorf("无法创建数据目录：%w", err)
		}
		return lay, nil
	}

	// 开发布局：从仓库根目录、launcher 目录或当前目录找 server.mjs
	cwd, _ := os.Getwd()
	candidates := []string{
		filepath.Join(exeDir, "..", "server.mjs"),
		filepath.Join(cwd, "server.mjs"),
		filepath.Join(cwd, "..", "server.mjs"),
	}
	for _, serverPath := range candidates {
		serverPath = filepath.Clean(serverPath)
		if fileExists(serverPath) {
			appDir := filepath.Dir(serverPath)
			nodeBin := os.Getenv("SCRCPY_NODE")
			if nodeBin == "" {
				nodeBin, err = exec.LookPath("node")
				if err != nil {
					return layout{}, fmt.Errorf("找不到 node，可设置 SCRCPY_NODE 指定路径")
				}
			}
			adbPath := os.Getenv("ADB_BIN")
			if adbPath == "" {
				adbPath, err = exec.LookPath("adb")
				if err != nil {
					return layout{}, fmt.Errorf("找不到 adb：请安装 Android SDK Platform-Tools，或使用绿色包")
				}
			}
			lay := layout{
				Packaged: false,
				ExeDir:   exeDir,
				AppDir:   appDir,
				NodeBin:  nodeBin,
				ADBPath:  adbPath,
				JarPath:  filepath.Join(appDir, "vendor", "scrcpy", "scrcpy-server"),
				DataDir:  filepath.Join(appDir, "data"),
				TLSDir:   filepath.Join(appDir, "data", "tls"),
				LogDir:   filepath.Join(appDir, "data", "logs"),
			}
			if !fileExists(lay.JarPath) {
				return lay, fmt.Errorf("缺少 scrcpy-server：%s", lay.JarPath)
			}
			if err := os.MkdirAll(lay.LogDir, 0o755); err != nil {
				return lay, fmt.Errorf("无法创建数据目录：%w", err)
			}
			return lay, nil
		}
	}

	return layout{}, fmt.Errorf("没有找到 app/server.mjs（绿色包）或 server.mjs（源码目录）")
}

// resourceRoot 处理 macOS .app：可执行文件在 Contents/MacOS/ 下，
// 而 app/、runtime/、tools/、data/ 在 .app 的上一级（包根目录）。
func resourceRoot(exeDir string) string {
	if runtime.GOOS == "darwin" && filepath.Base(exeDir) == "MacOS" {
		contents := filepath.Dir(exeDir)
		if filepath.Base(contents) == "Contents" {
			return filepath.Dir(filepath.Dir(contents))
		}
	}
	return exeDir
}

func fileExists(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir()
}

func isInteractive() bool {
	info, err := os.Stdin.Stat()
	if err != nil {
		return false
	}
	return info.Mode()&os.ModeCharDevice != 0
}
