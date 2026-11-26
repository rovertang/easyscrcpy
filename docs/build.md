# 构建绿色包

绿色包（`launcher` + 内置 Node / adb / scrcpy-server）由 `scripts/build-package.mjs`
在开发仓库里构建。

## 1. 命令

```bash
node scripts/build-package.mjs                # 构建全部四个目标
node scripts/build-package.mjs linux-x64      # 只构建一个
node scripts/build-package.mjs win-x64 darwin-arm64
```

产物输出到 `dist/`：

```text
easy-scrcpy-v<版本>-linux-x64.tar.gz
easy-scrcpy-v<版本>-win-x64.zip
easy-scrcpy-v<版本>-darwin-arm64.tar.gz
easy-scrcpy-v<版本>-darwin-x64.tar.gz
SHA256SUMS.txt
```

单包约 41–54 MB（主要是 Node 运行时；macOS 的 `.app` 会多一份启动器）。

## 2. 包内结构

```text
easy-scrcpy-v<版本>-<平台>/
├─ launcher[.exe]        启动器（菜单 + 开机服务管理；Windows 带图标与版本信息）
├─ 易镜.app/             macOS：Finder 里双击启动（内含图标与 Info.plist）
├─ runtime/node[.exe]    Node 运行时
├─ tools/adb[.exe]       adb（取自 scrcpy 官方发布包；Windows 另带两个 DLL）
├─ app/                  服务端与前端
│  ├─ server.mjs
│  ├─ src/  public/
│  ├─ vendor/scrcpy/scrcpy-server
│  ├─ node_modules/ws/
│  ├─ package.json
│  └─ LICENSE
├─ third-party/node-LICENSE.txt
├─ data/                 首次运行生成：配置、证书、日志
├─ LICENSE               Apache-2.0
├─ 使用说明.txt
├─ 使用说明-完整版.md     # 即 docs/usage.md
└─ THIRD-PARTY.txt
```

## 3. 构建脚本做了什么

1. 从 Node.js 官方下载对应平台的 Node 运行时（缓存 `.toolchain/downloads`）；
2. 从 scrcpy 官方 release 下载发布包，只取 `adb`（Windows 另取两个 DLL）；
3. 没有 Go 时自动下载 Go 工具链到 `.toolchain/go`，交叉编译启动器；
   Windows 资源工具 `go-winres` 首次构建时自动安装（可用 `GOPROXY` 指定镜像）；
4. Windows 用 `build/icon.ico` 生成 `rsrc_windows_amd64.syso`（图标 + 版本信息）；
   macOS 用 `build/icon.icns` 组装 `易镜.app`；
5. 组装 `app/`（服务端 + 前端 + `ws` + `scrcpy-server`）；
6. 生成 `使用说明.txt`、`THIRD-PARTY.txt`，并把 `docs/usage.md` 复制为
   `使用说明-完整版.md`；
7. 输出到 `dist/`：Windows 为 `.zip`，Linux / macOS 为 `.tar.gz`，并打印 SHA-256，
   最后重写 `dist/SHA256SUMS.txt`。

## 4. 依赖与缓存

| 依赖 | 说明 |
| --- | --- |
| Node 24 | 构建脚本自身 |
| `tar` | 打 Linux / macOS 包 |
| `python3` | 打 Windows zip（可在 WSL / Git Bash 里跑） |
| 网络 | 首次下载 Node / scrcpy / Go；之后走 `.toolchain/` 缓存 |

`.toolchain/` 约 1.4 GB，已被 gitignore；删掉后下次构建会重新下载。
Go 工具链由 `ensureGo()` 安装，`GOPROXY` 默认 `https://goproxy.cn,direct`。

## 5. 图标

图标由 `scripts/build-icons.mjs` 从 `public/assets/logo.svg` 生成（需要 Chrome / Chromium）：

```bash
CHROME_BIN=/path/to/chrome node scripts/build-icons.mjs
```

生成 `build/icon.ico`、`build/icon.icns`、`build/icon-1024.png`。
这三个文件已提交到仓库，日常构建不需要重跑。

## 6. 版本号

`package.json` 的 `version` 是唯一版本源：包名、Windows 文件属性、服务 banner、
页面页脚都读它。发布前只改这一处（`package-lock.json` 的两处同步更新）。

## 7. 签名与发布

构建脚本不做代码签名。Windows Authenticode、macOS 公证的步骤和所需材料见
[release.md](release.md)。

## 8. 构建后部署到本机实例

```bash
DEPLOY_DIR=/path/to/deployment npm run deploy:restart    # 构建 linux 包 + 同步到 /path/to/deployment + 重启服务
DEPLOY_DIR=/path/to/deployment npm run deploy:dist       # 同时把 dist/ 归档到部署目录
```

本机部署目录就是绿色包布局，由 `launcher` 安装的 systemd 用户服务运行；
同步细节见 [deploy.md](deploy.md)。
