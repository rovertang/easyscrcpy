# 易镜 EasyScrcpy

> 在浏览器里实时投屏并操作 Android 设备（车机 / 手机），自带设备终端。

易镜不跑 ffmpeg、不转码：服务端直接实现 **scrcpy 5.x 协议**，把设备编码器产出的
H.264 原始数据经 WebSocket 原样转发给浏览器，由 **WebCodecs `VideoDecoder`** 硬解后
画到 `<canvas>`；触摸事件走 scrcpy 的 control socket，所以拖动跟手。

**浏览器就是客户端**，没有独立的客户端程序。产品只交付一种形态：**带启动器的绿色包**；
启动器除了菜单式启动，还可以把服务安装成“开机自动运行”。源码运行只用于开发调试。

## 交付形态

| | 绿色包（产品） | 源码（开发） |
| --- | --- | --- |
| 适合 | 同事、客户、U 盘 / 共享盘、服务器常驻 | 改代码、调试、构建 |
| 需要 | 解压即用（内置 Node、adb、scrcpy-server） | Node ≥ 22.5、adb |
| 启动 | 双击 `launcher[.exe]` / `易镜.app`，或 `launcher --start` | `npm run dev` / `npm start` |
| 开机服务 | 菜单 11 安装；Linux systemd 用户服务 / macOS LaunchAgent / Windows 计划任务 | 不提供（开发用） |
| 产物 | Windows x64 / Linux x64 / macOS arm64 / macOS x64 | 仓库本身 |

> 两种方式运行的是同一个 `server.mjs`，功能、接口、页面完全一致；绿色包只是把服务端、
> 启动器、Node 和 adb 打在一起。启动器会注入包内路径、根路径 `/` 和自签证书目录。

## 功能

- **设备与屏幕**：`adb devices -l` 自动发现；`dumpsys display` 列出每块活动屏幕
  （内置屏、HDMI、折叠屏副屏），同设备多屏各占一张卡片，可同时观看。
- **实时画面**：每块屏幕一个 scrcpy-server 实例，`adb reverse` 回连；优先硬解，
  不支持时回退软件解码；默认 1280 长边 / 60 fps / 16 Mbps。
- **新观众秒开**：回放最近 GOP（≤ 2.5 s / 8 MB），缓存过期则请求新的 IDR。
- **操作与输入**：鼠标点击 / 拖动 / 长按 / 滚轮，卡片控制栏（返回、主页、多任务、
  电源、音量、键盘、截图、横竖屏、全屏），键盘快捷键，设备端串行化限速。
- **截图与横竖屏**：设备原始分辨率 PNG；`wm user-rotation` 锁定 / 恢复自动旋转。
- **设备终端**：xterm.js 直连 `adb -s <serial> shell`（设备端，不是本机 shell），
  多观众共享会话与回滚缓冲。
- **团队访问**：可选访问口令（HttpOnly 签名 Cookie）、只读模式、Host 白名单、
  按 IP 限速；局域网 HTTPS 使用自签证书，浏览器告警页点「高级 → 继续前往」。
- **启动器**：菜单式配置端口 / 局域网 / 浏览器 / 口令 / 只读；自动选端口、
  自动开浏览器、日志落盘、退出清理进程树；**可安装为开机服务**并管理启停。

## 目录与职责

| 路径 | 角色 | 说明 |
| --- | --- | --- |
| `/path/to/easyscrcpy` | **开发目录** | 改代码、跑测试、构建绿色包；Git 仓库 |
| `/path/to/deployment` | **部署目录** | 绿色包布局（`launcher` + `app/` + `runtime/` + `tools/` + `data/`），由 systemd 用户服务运行 |

> 部署目录不写代码：`DEPLOY_DIR=/path/to/deployment npm run deploy` 会构建 Linux 绿色包并同步过去，保留 `data/`、
> `dist/` 和部署说明。详见 [docs/deploy.md](docs/deploy.md)。

## 快速开始（开发）

| 依赖 | 要求 | 说明 |
| --- | --- | --- |
| Node.js | **≥ 22.5**（验证于 24.22） | 运行时依赖只有纯 JS 的 `ws` |
| adb | Android SDK Platform-Tools | 在 `PATH` 中，或用 `ADB_BIN` 指定 |
| 浏览器 | Chrome / Edge 94+ | 必须有 WebCodecs H.264 解码 |
| Android 设备 | 开发者选项 + USB 调试 | 建议 Android 8.0+；横竖屏 11+ |

```bash
cd /path/to/easyscrcpy
npm install                                  # 仅安装 ws

adb devices                                  # 状态必须是 device
npm run dev                                  # http://127.0.0.1:18090/
# 或指定端口 / 关闭 TLS：
SCRCPY_PORT=18090 SCRCPY_TLS=0 npm start
```

开发时不要占用部署实例的 `8090`；`npm run dev` 默认用 `18090`。
默认根路径为 `/`。反代可剥除 `/scrcpy` 前缀，也可保留前缀并设置 `SCRCPY_BASE_PATH=/scrcpy`。

## 目录结构

```text
easyscrcpy/
├─ server.mjs                 # 唯一入口：HTTP/HTTPS、静态页、/api、TLS 网关、优雅退出
├─ src/
│  ├─ config.mjs              # 环境变量 → 配置
│  ├─ http.mjs                # JSON / 静态文件 / 错误辅助
│  ├─ screen.mjs              # 设备与屏幕发现、流会话、GOP、输入、截图、方向
│  ├─ scrcpy-client.mjs       # scrcpy 5.x 协议（push / reverse / video + control）
│  ├─ auth.mjs                # 访问口令、只读模式、签名会话 Cookie
│  ├─ shell.mjs               # 设备终端会话
│  ├─ ws.mjs                  # 两条 WebSocket 的 upgrade 路由
│  └─ tls.mjs                 # 自签证书生成（openssl；无 CA）
├─ public/                    # 前端：screen.html + assets（screen.js / shell-panel.js / xterm）
├─ vendor/scrcpy/             # scrcpy-server 5.0.1、VERSION、LICENSE
├─ launcher/                  # Go 启动器：菜单、证书、进程、日志、开机服务
│  ├─ service_linux.go        # systemd 用户服务
│  ├─ service_darwin.go       # LaunchAgent
│  ├─ service_windows.go      # 计划任务（登录时启动）
│  └─ service.go              # 服务命令的公共流程
├─ build/                     # 图标（icon.ico / icon.icns / icon-1024.png）
├─ scripts/
│  ├─ build-package.mjs       # 绿色包构建（四平台）
│  ├─ build-icons.mjs         # 从 logo.svg 生成图标
│  ├─ check-sensitive.mjs     # 敏感内容扫描
│  └─ deploy-local.sh         # 构建 linux 包并部署到 /path/to/deployment
├─ tests/                     # 5 个 e2e（basepath / auth 免设备）
├─ docs/                      # 使用、部署、架构、构建、发布文档
├─ .toolchain/                # 构建缓存：Node / scrcpy / Go（gitignore，约 1.4 GB）
├─ dist/                      # 构建产物（gitignore）
└─ data/                      # 本地开发运行数据（gitignore）
```

部署目录的布局：

```text
/path/to/deployment/
├─ launcher
├─ app/                       # server.mjs + src + public + vendor + ws
├─ runtime/node
├─ tools/adb
├─ data/                      # launcher.json、tls、logs、deployed.json
├─ dist/                      # 绿色包归档
└─ README.md
```

## 开发工作流

```bash
npm run dev            # 热重载开发（18090，HTTP，根路径）
npm run test:http      # 免设备回归：敏感扫描 + 根路径/子路径兼容 + 鉴权
npm test               # 全量 e2e（需要设备 + Chrome）
npm run package        # 构建四平台绿色包 → dist/
DEPLOY_DIR=/path/to/deployment npm run deploy         # 构建 linux 包 + 同步到部署目录（不重启）
DEPLOY_DIR=/path/to/deployment npm run deploy:restart # 构建 + 同步 + 重启开机服务（推荐）
```

- **版本号唯一来源**是 `package.json` 的 `version`：服务端 banner、页面、包名、
  Windows 文件属性都读它。发布前只改这一处。
- 提交/纳入版本管理前跑 `npm run check:sensitive`，确保没有内网域名、凭据或私钥。
- 构建缓存（`.toolchain/`）和产物（`dist/`、`data/`）都不入库。
- 部署只保留数据和说明：`data/`、`dist/`、部署目录的 `README.md` 不会被覆盖。

## 开机服务

绿色包内置，不需要额外的安装包：

```bash
./launcher                              # 菜单 11 安装 / 12 卸载 / 13 状态 / 14 重启
./launcher --install-service            # 安装并启动
./launcher --uninstall-service          # 卸载（保留 data/）
./launcher --service-status
./launcher --service-stop
./launcher --service-restart
```

| 平台 | 实现 | 启动时机 |
| --- | --- | --- |
| Linux | systemd **用户**服务 `easy-scrcpy.service` | 登录后；`loginctl enable-linger $USER` 可开机即启动 |
| macOS | LaunchAgent `com.easyscrcpy.launcher` | 登录后 |
| Windows | 计划任务 `EasyScrcpy` | 登录时（隐藏窗口，不是 Windows 服务） |

服务复用 `launcher --start --no-browser`，端口、证书、口令、只读、日志与菜单启动完全一致。

## 测试

| 命令 | 依赖 | 覆盖内容 |
| --- | --- | --- |
| `npm run test:basepath` | 无 | 默认根路径、`/scrcpy` 兼容 308、页面/静态资源 |
| `npm run test:auth` | 无 | 口令登录、未登录 401、只读拦截、退出失效 |
| `npm run test:http` | 无 | `check:sensitive` + 上面两项 |
| `npm run test:screen` | 服务 + 已授权设备 + Chrome | API、WS 元数据 / 关键帧 / GOP 回放、触摸、浏览器解码 |
| `npm run test:shell` | 已授权设备 | 设备终端：PTY、UTF-8 分片、回放、resize、退出码 |
| `npm run test:shell-ui` | 服务 + 设备 + Chrome | 终端面板注入、开关、键盘输入、布局 |

```bash
npm run test:http
SCREEN_ORIGIN=https://127.0.0.1:8090 npm run test:screen
npm run test:shell
npm run test:shell-ui
```

## 构建与发布（速览）

```bash
npm run package                     # 四平台
node scripts/build-package.mjs linux-x64
```

产物在 `dist/`：`easy-scrcpy-v<版本>-{linux-x64,win-x64,darwin-arm64,darwin-x64}.{tar.gz,zip}`
和 `SHA256SUMS.txt`。首次构建会联网下载 Node / scrcpy / Go，之后走 `.toolchain/` 缓存。
签名与发布细节见 [docs/release.md](docs/release.md)。

## 文档

| 场景 | 文档 |
| --- | --- |
| 第一次给别人用 / 绿色包操作 / 开机服务 | [docs/usage.md](docs/usage.md) |
| 本机部署实例、systemd、反代、更新回滚 | [docs/deploy.md](docs/deploy.md) |
| 工作原理、协议、接口、全部环境变量 | [docs/architecture.md](docs/architecture.md) |
| 打绿色包、图标 | [docs/build.md](docs/build.md) |
| 版本、发布、代码签名 / 公证 | [docs/release.md](docs/release.md) |

## 安全默认值

- **默认没有登录、只监听 `127.0.0.1`**。打开局域网访问时建议同时设置
  `SCRCPY_PASSWORD`；只演示不想让人操作时打开 `SCRCPY_READONLY=1`。
- 口令是团队共享的单一密码，没有账号、角色和审计；需要更强隔离请在反代做认证。
- 局域网 HTTPS 是**自签证书**：不生成 CA、不提供证书下载；浏览器提示时点
  「高级 → 继续前往」。IP 变化会自动重签。
- 设备终端只执行 `adb shell`，不提供任何本机命令入口。
- 不要把端口映射到公网；远程访问走 VPN。
- 绿色包二进制未签名（Windows SmartScreen / macOS Gatekeeper 会提示），
  属于本地工具的预期行为。

## 已知限制

- 只支持 H.264，不支持 H.265 / AV1；无音频、无录制。
- 浏览器仅验证 Chromium 内核；Safari / Firefox 不保证可用。
- 文本注入仅 ASCII；剪贴板、文件传输、应用安装未实现。
- 旋转、外接屏截图依赖 Android 11+ / 12+。
- Windows 的“开机服务”是登录时启动的计划任务，不是 Windows 服务。
- Linux 包依赖 glibc，不适用于 Alpine / musl。

完整清单和排查方法见 [docs/usage.md](docs/usage.md)。

## 第三方组件

| 组件 | 版本 | 许可证 | 用途 |
| --- | --- | --- | --- |
| [scrcpy-server](https://github.com/Genymobile/scrcpy) | 5.0.1 | Apache-2.0 | 设备端采集与输入注入 |
| adb（scrcpy 官方发布包内） | 37.0.1 | Apache-2.0 | 设备连接、反向隧道、截图、终端 |
| [Node.js](https://nodejs.org) | 24.22.3 | MIT | 绿色包内置运行时 |
| [xterm.js](https://github.com/xtermjs/xterm.js) | vendored | MIT | 设备终端渲染 |
| [ws](https://github.com/websockets/ws) | 8.23.0 | MIT | WebSocket 服务端 |

本体以 Apache-2.0 发布，许可证全文见 [LICENSE](LICENSE)。
