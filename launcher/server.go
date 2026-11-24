package main

import (
	"bufio"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"
)

type ringLog struct {
	mu    sync.Mutex
	lines []string
	max   int
}

func newRingLog(max int) *ringLog {
	return &ringLog{max: max}
}

func (r *ringLog) add(line string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.lines = append(r.lines, line)
	if len(r.lines) > r.max {
		r.lines = r.lines[len(r.lines)-r.max:]
	}
}

func (r *ringLog) tail(n int) []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	if n <= 0 || n > len(r.lines) {
		n = len(r.lines)
	}
	out := make([]string, n)
	copy(out, r.lines[len(r.lines)-n:])
	return out
}

type pidRecord struct {
	PID  int `json:"pid"`
	Port int `json:"port"`
}

type serverProc struct {
	lay     layout
	cfg     config
	port    int
	tlsOn   bool
	cmd     *exec.Cmd
	logPath string
	logOut  *os.File
	ring    *ringLog
	exited  chan struct{}
	running bool
	mu      sync.Mutex
}

func newServerProc(lay layout, cfg config) *serverProc {
	return &serverProc{lay: lay, cfg: cfg, ring: newRingLog(400)}
}

func (s *serverProc) start(echo bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.running {
		return nil
	}

	if isRunning(s.cfg.Port) {
		return fmt.Errorf("端口 %d 上已经有一个投屏服务在运行，请先停止它", s.cfg.Port)
	}

	port, err := pickPort(s.cfg.Port, s.cfg.LAN)
	if err != nil {
		return err
	}
	if port != s.cfg.Port {
		fmt.Printf("端口 %d 被占用，改用 %d。\n", s.cfg.Port, port)
	}

	tlsOn := true
	if err := ensureTLS(s.lay.TLSDir, s.cfg.Hostnames); err != nil {
		tlsOn = false
		fmt.Printf("⚠ 无法生成本地 HTTPS 证书：%v\n  将以纯 HTTP 启动（仅本机可见画面）。\n", err)
	}

	logPath := filepath.Join(s.lay.LogDir, "server-"+time.Now().Format("20060102-150405")+".log")
	logOut, err := os.Create(logPath)
	if err != nil {
		return fmt.Errorf("无法创建日志文件：%w", err)
	}

	host := "127.0.0.1"
	if s.cfg.LAN {
		host = "0.0.0.0"
	}
	env := mergeEnv(map[string]string{
		"SCRCPY_HOST":       host,
		"SCRCPY_PORT":       fmt.Sprintf("%d", port),
		"SCRCPY_BASE_PATH":  "/",
		"SCRCPY_TLS":        fmt.Sprintf("%d", boolInt(tlsOn)),
		"SCRCPY_TLS_DIR":    s.lay.TLSDir,
		"SCRCPY_VERSION":    version,
		"ADB_BIN":           s.lay.ADBPath,
		"SCRCPY_SERVER_JAR": s.lay.JarPath,
		"SCRCPY_LOG":        "1",
		"SCRCPY_PASSWORD":   s.cfg.Password,
		"SCRCPY_READONLY":   fmt.Sprintf("%d", boolInt(s.cfg.ReadOnly)),
	})

	cmd := exec.Command(s.lay.NodeBin, "--no-warnings=ExperimentalWarning", "server.mjs")
	cmd.Dir = s.lay.AppDir
	cmd.Env = env
	cmd.Stdin = nil
	setProcAttr(cmd)

	stdout, err := cmd.StdoutPipe()
	if err != nil {
		logOut.Close()
		return err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		logOut.Close()
		return err
	}

	if err := cmd.Start(); err != nil {
		logOut.Close()
		return fmt.Errorf("无法启动服务进程：%w", err)
	}

	s.cmd = cmd
	s.port = port
	s.tlsOn = tlsOn
	s.logPath = logPath
	s.logOut = logOut
	s.exited = make(chan struct{})
	s.running = true

	fmt.Fprintf(logOut, "== 易镜 %s 启动于 %s ==\n", version, time.Now().Format(time.RFC3339))
	fmt.Fprintf(logOut, "== 端口: %d, 局域网: %v, TLS: %v ==\n\n", port, s.cfg.LAN, tlsOn)

	go s.drain(stdout, echo, logOut)
	go s.drain(stderr, echo, logOut)

	waitCh := make(chan error, 1)
	go func() {
		err := cmd.Wait()
		waitCh <- err
		close(s.exited)
	}()

	deadline := time.Now().Add(25 * time.Second)
	for time.Now().Before(deadline) {
		if isRunning(port) {
			writePID(s.lay, pidRecord{PID: cmd.Process.Pid, Port: port})
			return nil
		}
		select {
		case err := <-waitCh:
			s.running = false
			msg := s.logTail(12)
			logOut.Close()
			s.logOut = nil
			removePID(s.lay)
			if err != nil {
				return fmt.Errorf("服务启动失败：%v\n%s", err, msg)
			}
			return fmt.Errorf("服务进程启动后立即退出：\n%s", msg)
		case <-time.After(150 * time.Millisecond):
		}
	}

	s.stopLocked()
	return fmt.Errorf("服务在 25 秒内没有就绪，请查看日志：%s", logPath)
}

func (s *serverProc) drain(r io.Reader, echo bool, out *os.File) {
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	for scanner.Scan() {
		line := scanner.Text()
		s.ring.add(line)
		if out != nil {
			fmt.Fprintln(out, line)
		}
		if echo {
			fmt.Println(line)
		}
	}
}

func (s *serverProc) stop() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.stopLocked()
}

func (s *serverProc) stopLocked() {
	if !s.running || s.cmd == nil {
		return
	}
	terminateProcess(s.cmd)
	select {
	case <-s.exited:
	case <-time.After(5 * time.Second):
		forceKillProcess(s.cmd)
		select {
		case <-s.exited:
		case <-time.After(2 * time.Second):
		}
	}
	if s.logOut != nil {
		s.logOut.Close()
		s.logOut = nil
	}
	s.running = false
	s.cmd = nil
	removePID(s.lay)
}

func (s *serverProc) isRunningNow() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.running
}

func (s *serverProc) currentPort() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.port == 0 {
		return s.cfg.Port
	}
	return s.port
}

func (s *serverProc) updateConfig(cfg config) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.cfg = cfg
}

func (s *serverProc) localURL() string {
	return fmt.Sprintf("http://127.0.0.1:%d/", s.currentPort())
}

func (s *serverProc) lanURLs() []string {
	return lanURLs(s.currentPort())
}

func (s *serverProc) logTail(n int) string {
	lines := s.ring.tail(n)
	if len(lines) == 0 {
		return "（没有日志输出）"
	}
	return strings.Join(lines, "\n")
}

func (s *serverProc) logFile() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.logPath
}

// mergeEnv 覆盖指定的环境变量（同名的旧值先移除），避免用户全局环境里的
// SCRCPY_* / ADB_BIN 把启动器的设置盖掉。Windows 环境变量名不区分大小写。
func mergeEnv(overrides map[string]string) []string {
	skip := make(map[string]bool, len(overrides))
	for name := range overrides {
		skip[strings.ToUpper(name)] = true
	}
	env := make([]string, 0, len(os.Environ())+len(overrides))
	for _, kv := range os.Environ() {
		idx := strings.IndexByte(kv, '=')
		if idx <= 0 {
			continue
		}
		name := kv[:idx]
		if runtime.GOOS == "windows" {
			name = strings.ToUpper(name)
		}
		if skip[name] || skip[strings.ToUpper(kv[:idx])] {
			continue
		}
		env = append(env, kv)
	}
	names := make([]string, 0, len(overrides))
	for name := range overrides {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		env = append(env, name+"="+overrides[name])
	}
	return env
}

func boolInt(v bool) int {
	if v {
		return 1
	}
	return 0
}

func pickPort(preferred int, lan bool) (int, error) {
	host := "127.0.0.1"
	if lan {
		host = "0.0.0.0"
	}
	for port := preferred; port <= preferred+20 && port <= 65535; port++ {
		listener, err := net.Listen("tcp", fmt.Sprintf("%s:%d", host, port))
		if err == nil {
			listener.Close()
			return port, nil
		}
	}
	return 0, fmt.Errorf("端口 %d-%d 都被占用，请修改端口", preferred, preferred+20)
}

func isRunning(port int) bool {
	client := &http.Client{
		Timeout: 900 * time.Millisecond,
		Transport: &http.Transport{
			TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
		},
	}
	for _, scheme := range []string{"http", "https"} {
		resp, err := client.Get(fmt.Sprintf("%s://127.0.0.1:%d/healthz", scheme, port))
		if err != nil {
			continue
		}
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		resp.Body.Close()
		if resp.StatusCode == http.StatusOK && strings.Contains(string(body), `"name":"scrcpy"`) {
			return true
		}
	}
	return false
}

func lanURLs(port int) []string {
	ifaces, err := net.Interfaces()
	if err != nil {
		return nil
	}
	var urls []string
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addrs {
			var ip net.IP
			switch v := addr.(type) {
			case *net.IPNet:
				ip = v.IP
			case *net.IPAddr:
				ip = v.IP
			}
			if ip == nil || ip.IsLoopback() || ip.IsLinkLocalUnicast() {
				continue
			}
			if v4 := ip.To4(); v4 != nil {
				urls = append(urls, fmt.Sprintf("https://%s:%d/", v4.String(), port))
			}
		}
	}
	return urls
}

func writePID(lay layout, rec pidRecord) {
	data, err := json.Marshal(rec)
	if err != nil {
		return
	}
	_ = os.WriteFile(filepath.Join(lay.DataDir, "launcher.pid"), data, 0o644)
}

func readPID(lay layout) (pidRecord, bool) {
	var rec pidRecord
	data, err := os.ReadFile(filepath.Join(lay.DataDir, "launcher.pid"))
	if err != nil {
		return rec, false
	}
	if err := json.Unmarshal(data, &rec); err != nil || rec.PID <= 0 {
		return rec, false
	}
	return rec, true
}

func removePID(lay layout) {
	_ = os.Remove(filepath.Join(lay.DataDir, "launcher.pid"))
}
