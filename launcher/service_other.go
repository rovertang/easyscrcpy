//go:build !linux && !darwin && !windows

package main

import (
	"fmt"
)

func serviceDescribe() string {
	return "开机服务"
}

func serviceInstall(lay layout) error {
	return fmt.Errorf("当前平台不支持安装开机服务，请手动配置")
}

func serviceUninstall(lay layout) error {
	return fmt.Errorf("当前平台不支持开机服务")
}

func serviceStop(lay layout) error {
	return fmt.Errorf("当前平台不支持开机服务")
}

func serviceRestart(lay layout) error {
	return fmt.Errorf("当前平台不支持开机服务")
}

func serviceInstalled() bool {
	return false
}

func serviceActive(lay layout) bool {
	return false
}

func serviceStatus(lay layout) {
	fmt.Println("服务: 当前平台不支持开机服务")
}

func serviceSummary(lay layout) string {
	return "不支持"
}
