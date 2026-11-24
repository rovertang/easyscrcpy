# 发布与签名

## 1. 版本号

`package.json` 的 `version` 是**唯一版本源**：

- `src/config.mjs` 从 `package.json` 读取版本（banner、`/api/system`、页面页脚）；
- `scripts/build-package.mjs` 用同一个值生成包名和 Windows 文件属性；
- 启动器源码里的 `1.0.0-dev` 只用于直接 `go build` 的开发构建。

发布前只改 `package.json`（以及 `package-lock.json` 里的两处 `version`），
不要手改页面里的数字。

## 2. 发布流程

```bash
cd ~/Dev/easyscrcpy

# 1. 免设备回归（CI 也能跑）
npm run test:http

# 2. 有设备时跑全量
npm test

# 3. 重新生成图标（仅当 logo.svg 改动过）
CHROME_BIN=/path/to/chrome node scripts/build-icons.mjs

# 4. 四平台出包；结束时会重写 dist/SHA256SUMS.txt
npm run package
ls -lh dist/

# 5. 部署到本机绿色包实例（构建 linux 包 + 同步 + 重启服务）
npm run deploy:restart
# 需要把 dist 一并归档到部署目录时：
npm run deploy:dist
```

产物：`easy-scrcpy-v<版本>-{linux-x64,win-x64,darwin-arm64,darwin-x64}.{tar.gz,zip}`
和 `SHA256SUMS.txt`。

## 3. Git 仓库

- 开发目录：`~/Dev/easyscrcpy`（git 仓库，主分支 `main`）；部署目录：`~/Dev/web/scrcpy`（绿色包布局）。
- 远端 `origin` 是团队内网 Gitea 的 **SSH** 地址。主机名与用户名不写进仓库文件：
  `npm run check:sensitive` 会拦截内网域名，地址见本机 `git remote -v` 或询问维护者。
- 新克隆后确认远端与分支：

  ```bash
  git remote add origin ssh://git@<Gitea 主机>:<SSH 端口>/<用户>/easyscrcpy.git
  git fetch origin && git checkout main
  ```

- 提交前跑 `npm run check:sensitive`，确保没有内网域名、主机名、凭据或私钥入库。
- 发布提交建议打 tag：

  ```bash
  git tag -a v1.0.0 -m "易镜 EasyScrcpy v1.0.0"
  git push origin main --tags
  ```

- **不要**把 `dist/`、`data/`、`.toolchain/`、`node_modules/` 提交进仓库。

## 4. 发布方式：本地构建 + 手动 Release

不使用 tag 触发器，也不依赖 CI runner。构建在本地完成，产物手工上传：

1. `npm run check:sensitive` 和 `npm test`（无设备时 `npm run test:http`）；
2. `npm run package`，确认 `dist/SHA256SUMS.txt` 已按新包更新；
3. 在仓库的 Releases → New Release 里以版本号命名，上传 `dist/` 下的四个包
   和 `SHA256SUMS.txt`；
4. 需要撤销时删除 release 和附件即可，不依赖流水线。

## 5. 代码签名 / Apple 公证

当前产物**未签名**，所以 Windows SmartScreen 和 macOS Gatekeeper 会提示。
消除提示需要证书和账号，这些只能由项目方提供，构建脚本无法代替：

### Windows

- 需要一张 **Authenticode 代码签名证书**（OV 或 EV，`.pfx` + 密码）。
  OV 证书需要时间积累 SmartScreen 信誉；EV 证书通常立刻建立信誉。
- 用 `signtool sign /fd sha256 /f cert.pfx /p <密码> launcher.exe`（Windows），
  或 `osslsigncode`（Linux）。
- 时间戳加 `/tr http://timestamp.digicert.com /td sha256`，证书过期后签名仍有效。

### macOS

- 需要 **Apple Developer Program** 和 **Developer ID Application** 证书。
- 步骤（必须在 macOS 上执行）：
  1. `codesign --force --options runtime --timestamp --sign "Developer ID Application: …" 易镜.app`
     （先签 `Contents/MacOS/launcher`，再签整个 `.app`）；
  2. `xcrun notarytool submit 易镜.app.zip --apple-id … --team-id … --password … --wait`；
  3. `xcrun stapler staple 易镜.app`。
- 公证需要 App Store Connect API Key 或 App 专用密码，需要单独保管。

> 现状：构建脚本在 Linux 上交叉编译，没有签名步骤。要签名，建议在一台 Mac 上
> 对 `dist/*.darwin-*.tar.gz` 解包、签名、重新打包。
> **这一步需要证书和 Apple 账号后才能真正完成。**

## 6. 自动更新

暂缓。等“本地构建 → release → 发布目录同步”的流程稳定后，再做
“检查新版本 → 下载 → 替换 app/ → 保留 data/”。当前升级方式仍是替换整个文件夹。

## 7. 发布前待办

- [x] 配置 git remote，完成首次推送。
- [x] 首次推送前跑 `npm run check:sensitive`，确认仓库内没有敏感内容。
- [ ] 下载校验：`build-package.mjs` 目前只检查压缩包大小，未校验 Node / scrcpy
  官方 SHA256；`go-winres` 用 `@latest` 未锁版本。供应链要求高时补上。
- [ ] 代码签名 / Apple 公证（需证书与 Apple 账号，见上文）。
- [ ] 自动更新（等发布流程稳定后再做）。
- [ ] 如需用局域网内的域名访问，把域名加进 `SCRCPY_ALLOWED_HOSTS`。
