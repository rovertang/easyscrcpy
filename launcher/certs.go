package main

import (
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"fmt"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

const (
	serverValidity = 3650 * 24 * time.Hour
	renewBefore    = 30 * 24 * time.Hour
)

// ensureTLS 在 dir 下准备一张自签服务端证书（不生成 CA）。
//
// 它替代了对 openssl 命令的依赖：绿色包在 Windows 上不需要额外安装任何东西。
// 证书 SAN 覆盖回环、主机名与全部局域网 IPv4；本机 IP 变化或证书临近过期时
// 自动重签。首次访问时浏览器会提示证书不受信任，点「高级 → 继续前往」即可。
func ensureTLS(dir string, extraHosts []string) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("无法创建证书目录：%w", err)
	}

	dnsNames, ips := collectHosts(extraHosts)

	certPath := filepath.Join(dir, "server.crt")
	keyPath := filepath.Join(dir, "server.key")
	if certUsable(certPath, dnsNames, ips) {
		return nil
	}

	certPEM, key, err := createSelfSigned(dnsNames, ips)
	if err != nil {
		return err
	}
	if err := writePEM(certPath, "CERTIFICATE", certPEM, 0o644); err != nil {
		return err
	}
	return writePEM(keyPath, "RSA PRIVATE KEY", x509.MarshalPKCS1PrivateKey(key), 0o600)
}

func collectHosts(extra []string) ([]string, []net.IP) {
	dnsSet := map[string]bool{"localhost": true}
	ipSet := map[string]net.IP{
		"127.0.0.1": net.ParseIP("127.0.0.1"),
		"::1":       net.ParseIP("::1"),
	}
	if host, err := os.Hostname(); err == nil {
		host = strings.TrimSpace(host)
		if host != "" && !strings.ContainsAny(host, " \t/\\") {
			dnsSet[strings.ToLower(host)] = true
		}
	}
	for _, name := range extra {
		name = strings.TrimSpace(name)
		if name == "" {
			continue
		}
		if ip := net.ParseIP(name); ip != nil {
			ipSet[ip.String()] = ip
			continue
		}
		dnsSet[strings.ToLower(name)] = true
	}
	ifaces, err := net.Interfaces()
	if err == nil {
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
					ipSet[v4.String()] = v4
				}
			}
		}
	}

	dns := make([]string, 0, len(dnsSet))
	for name := range dnsSet {
		dns = append(dns, name)
	}
	sort.Strings(dns)
	ips := make([]net.IP, 0, len(ipSet))
	for _, ip := range ipSet {
		ips = append(ips, ip)
	}
	sort.Slice(ips, func(i, j int) bool { return ips[i].String() < ips[j].String() })
	return dns, ips
}

func createSelfSigned(dns []string, ips []net.IP) ([]byte, *rsa.PrivateKey, error) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		return nil, nil, err
	}
	serial, err := randomSerial()
	if err != nil {
		return nil, nil, err
	}
	now := time.Now()
	tpl := &x509.Certificate{
		SerialNumber:          serial,
		Subject:               pkix.Name{CommonName: "localhost", Organization: []string{"EasyScrcpy"}},
		NotBefore:             now.Add(-time.Hour),
		NotAfter:              now.Add(serverValidity),
		KeyUsage:              x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
		IsCA:                  false,
		DNSNames:              dns,
		IPAddresses:           ips,
	}
	der, err := x509.CreateCertificate(rand.Reader, tpl, tpl, &key.PublicKey, key)
	if err != nil {
		return nil, nil, err
	}
	return der, key, nil
}

func certUsable(path string, dns []string, ips []net.IP) bool {
	data, err := os.ReadFile(path)
	if err != nil {
		return false
	}
	block, _ := pem.Decode(data)
	if block == nil {
		return false
	}
	cert, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		return false
	}
	if time.Now().Add(renewBefore).After(cert.NotAfter) {
		return false
	}
	for _, name := range dns {
		found := false
		for _, existing := range cert.DNSNames {
			if strings.EqualFold(existing, name) {
				found = true
				break
			}
		}
		if !found {
			return false
		}
	}
	for _, ip := range ips {
		found := false
		for _, existing := range cert.IPAddresses {
			if existing.Equal(ip) {
				found = true
				break
			}
		}
		if !found {
			return false
		}
	}
	return true
}

func randomSerial() (*big.Int, error) {
	limit := new(big.Int).Lsh(big.NewInt(1), 128)
	return rand.Int(rand.Reader, limit)
}

func writePEM(path, blockType string, der []byte, mode os.FileMode) error {
	block := pem.EncodeToMemory(&pem.Block{Type: blockType, Bytes: der})
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, block, mode); err != nil {
		return err
	}
	if err := os.Chmod(tmp, mode); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}
