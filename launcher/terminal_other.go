//go:build !darwin

package main

func relaunchInTerminal() bool { return false }

func writeLauncherError(string) {}
