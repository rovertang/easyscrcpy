package main

import (
	"os"
	"testing"
)

func TestConfigAuthRoundTrip(t *testing.T) {
	lay := layout{DataDir: t.TempDir()}
	cfg := defaultConfig()
	cfg.Password = "abc12345"
	cfg.ReadOnly = true

	if err := saveConfig(lay, cfg); err != nil {
		t.Fatalf("saveConfig: %v", err)
	}
	info, err := os.Stat(configPath(lay))
	if err != nil {
		t.Fatalf("stat: %v", err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Fatalf("launcher.json 权限应为 0600，实际 %o", perm)
	}

	got := loadConfig(lay)
	if got.Password != cfg.Password {
		t.Fatalf("口令未持久化：%q", got.Password)
	}
	if !got.ReadOnly {
		t.Fatal("只读模式未持久化")
	}
}

func TestConfigOldFileDefaultsToNoAuth(t *testing.T) {
	lay := layout{DataDir: t.TempDir()}
	old := []byte(`{"lan":true,"openBrowser":true,"port":8090}`)
	if err := os.WriteFile(configPath(lay), old, 0o644); err != nil {
		t.Fatal(err)
	}
	got := loadConfig(lay)
	if got.Password != "" || got.ReadOnly {
		t.Fatalf("旧配置应默认关闭鉴权，实际 password=%q readonly=%v", got.Password, got.ReadOnly)
	}
}

func TestRandomPassword(t *testing.T) {
	for i := 0; i < 20; i++ {
		pw := randomPassword(6)
		if len(pw) != 6 {
			t.Fatalf("长度错误：%q", pw)
		}
		for _, ch := range pw {
			if !(ch >= 'a' && ch <= 'z' || ch >= '2' && ch <= '9') {
				t.Fatalf("口令含非预期字符：%q", pw)
			}
		}
	}
}
