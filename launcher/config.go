package main

import (
	"encoding/json"
	"os"
	"path/filepath"
)

type config struct {
	LAN         bool     `json:"lan"`
	OpenBrowser bool     `json:"openBrowser"`
	Port        int      `json:"port"`
	Hostnames   []string `json:"hostnames,omitempty"`
	// Password 非空表示启用访问口令；ReadOnly 开启后只能看，不能操作。
	// 和旧版本共用同一个 launcher.json，旧配置读进来就是关闭状态。
	Password string `json:"password,omitempty"`
	ReadOnly bool   `json:"readOnly,omitempty"`
}

func defaultConfig() config {
	return config{
		LAN:         false,
		OpenBrowser: true,
		Port:        8090,
	}
}

func configPath(lay layout) string {
	return filepath.Join(lay.DataDir, "launcher.json")
}

func loadConfig(lay layout) config {
	cfg := defaultConfig()
	data, err := os.ReadFile(configPath(lay))
	if err != nil {
		return cfg
	}
	if err := json.Unmarshal(data, &cfg); err != nil {
		return defaultConfig()
	}
	if cfg.Port < 1 || cfg.Port > 65535 {
		cfg.Port = 8090
	}
	return cfg
}

func saveConfig(lay layout, cfg config) error {
	if err := os.MkdirAll(lay.DataDir, 0o755); err != nil {
		return err
	}
	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	if err := os.WriteFile(configPath(lay), data, 0o600); err != nil {
		return err
	}
	// 口令是明文存的，配置文件只给当前用户读写。
	return os.Chmod(configPath(lay), 0o600)
}
