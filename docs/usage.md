# 使用方法

本文写给**使用者**：拿到绿色包的人、部署到服务器的人、以及第一次打开投屏页面的同事。
开发、构建、部署流程见 [deploy.md](deploy.md)、[build.md](build.md) 和仓库根目录的 [README](../README.md)。

---

## 1. 选择使用方式

| 方式 | 适合 | 需要 |
| --- | --- | --- |
| **绿色包** | 同事、客户、U 盘 / 共享盘分发、离线环境 | 解压即用；内置 Node、adb、scrcpy-server |
| **源码运行** | 开发调试、服务器常驻、接反向代理 | Node ≥ 22.5、adb、有写权限的目录 |

两种方式运行的是**同一套服务端**：浏览器就是客户端，没有单独的客户端程序。
功能、页面、接口、配置项完全一致，区别只是启动方式、依赖来源（系统 vs 包内）
和配置存储（环境变量 vs `data/launcher.json`）。

浏览器统一要求 **Chrome / Edge 94+**（需要 WebCodecs `VideoDecoder` 与 H.264 硬解）。
设备侧建议 Android 8.0+；横竖屏切换需要 11+；外接屏截图需要 12+。

---

## 2. 绿色包

### 2.1 解压与目录

把压缩包解压到**有写权限**的目录（不要放 `Program Files`、macOS 只读位置或只读网络盘）：

```text
easy-scrcpy-v1.0.1-<平台>/
├─ launcher[.exe]        启动器（Windows 带图标与版本信息）
├─ 易镜.app/             macOS：Finder 里双击（内含图标与 Info.plist）
├─ runtime/node[.exe]    Node 运行时
├─ tools/adb[.exe]       adb（取自 scrcpy 官方发布包）
├─ app/                  服务端与前端
├─ third-party/          Node.js 许可证
├─ data/                 首次运行生成：配置、证书、日志
├─ LICENSE               Apache-2.0
├─ 使用说明.txt
├─ 使用说明-完整版.md     完整手册（即 docs/usage.md）
└─ THIRD-PARTY.txt
```

### 2.2 第一次使用

1. 手机打开「开发者选项」和「USB 调试」，用数据线连电脑，手机弹窗点「允许」。
2. 启动启动器：
   - **Windows**：双击 `launcher.exe`
   - **macOS**：双击 `易镜.app`（首次允许它控制 Terminal；也可在终端运行 `./launcher`）
   - **Linux**：`chmod +x launcher && ./launcher`
3. 选 `1` 启动投屏，浏览器会自动打开 `http://127.0.0.1:8090/`。
4. 页面里出现设备卡片就说明连接成功；没有设备先选 `8` 检查 `adb devices`，
   状态必须是 `device`（不是 `unauthorized`）。
5. 需要常驻 / 开机自动运行：菜单 `11`（或 `launcher --install-service`），
   见 2.7。

### 2.3 启动器菜单

```text
 1) 启动投屏
 2) 打开浏览器
 3) 允许局域网访问: 开/关
 4) 自动打开浏览器: 开/关
 5) 修改端口
 6) 查看最近日志
 7) 停止服务
 8) 检查手机连接（adb devices）
 9) 访问口令: 开/关
10) 只读模式: 开/关
11) 安装为开机服务
12) 卸载开机服务
13) 查看服务状态
14) 重启服务
 0) 退出
```

- 自动挑选空闲端口（默认 8090，被占用时向后找 20 个），并记住到 `data/launcher.json`。
- 自动生成 HTTPS 证书（Go 内置，不依赖 openssl），本机 IP 变化时自动重签。
- 启动后自动打开浏览器（可关）；退出菜单会停掉服务，并按进程树清理 adb / node。
- 子进程日志写入 `data/logs/server-*.log`，菜单展示最近 40 行。

### 2.4 非交互 / 快捷方式 / 服务器

```bash
launcher --start                        # 前台启动，Ctrl+C 停止
launcher --start --lan                  # 本次允许局域网访问
launcher --start --no-browser           # 本次不打开浏览器
launcher --start --lan --no-browser     # 团队 / 服务器用法
launcher --status                       # 查看状态
launcher --stop                         # 停止服务
launcher --open                         # 打开浏览器
launcher --doctor                       # 检查 adb 与手机连接

launcher --install-service              # 安装并启动开机服务
launcher --uninstall-service            # 卸载开机服务（保留 data/）
launcher --service-status               # 查看开机服务状态
launcher --service-stop                 # 停止开机服务
launcher --service-restart              # 重启开机服务
launcher --version
```

命令行参数只影响本次运行，不会写入 `data/launcher.json`。

### 2.5 跨平台注意

| 平台 | 包名 | 首次运行 |
| --- | --- | --- |
| Windows 10/11 x64 | `...-win-x64.zip` | SmartScreen 提示时点「更多信息 → 仍要运行」 |
| Linux x86_64（glibc） | `...-linux-x64.tar.gz` | `chmod +x launcher`；部分发行版需加入 `plugdev` 组并安装 `android-udev-rules` |
| macOS Apple Silicon | `...-darwin-arm64.tar.gz` | 双击 `易镜.app`；被 Gatekeeper 拦截时右键 →「打开」，或 `xattr -dr com.apple.quarantine .` |
| macOS Intel | `...-darwin-x64.tar.gz` | 同上 |

绿色包**未签名 / 未公证**，系统提示是预期行为。它是纯本地工具：不写注册表、
不装服务、除本机端口外不联网。

### 2.6 卸载与升级

- 卸载：如果装过开机服务，先选菜单 `12` 卸载（或 `launcher --uninstall-service`），
  再删除整个文件夹。`data/` 会随文件夹一起删除；需要保留就先备份。
- 升级：用新包替换旧文件夹；把旧的 `data/` 目录拷过去可保留配置、口令和证书。
- 升级后如果装过服务，需要重启服务（菜单 `14`）让新代码生效。

---

### 2.7 安装为开机服务

绿色包自带服务管理，不需要额外的“服务器版”安装包。

**方式一：菜单**：运行 `launcher`，选 `11` 安装、`12` 卸载、`13` 查看状态、`14` 重启。

**方式二：命令行**：

```bash
./launcher --install-service      # 安装并启动
./launcher --service-status
./launcher --service-stop
./launcher --service-restart
./launcher --uninstall-service    # 卸载，保留 data/
```

平台差异：

| 平台 | 实现 | 启动时机 | 说明 |
| --- | --- | --- | --- |
| Linux | systemd **用户**服务 `easy-scrcpy.service` | 登录后 | 免 root；未登录也要开机启动时执行 `loginctl enable-linger $USER` |
| macOS | LaunchAgent `com.easyscrcpy.launcher` | 登录后 | 装到 `~/Library/LaunchAgents`，不需要管理员 |
| Windows | 计划任务 `EasyScrcpy` | 登录时 | 隐藏窗口启动；不是 Windows 服务，不需要管理员 |

- 服务复用 `launcher --start --no-browser`，端口、证书、口令、只读、日志与菜单启动一致。
- 服务读取 `data/launcher.json`。在菜单里改端口 / 局域网 / 口令 / 只读，
  启动器会自动重启服务让设置生效；如果直接编辑该文件，则执行
  `launcher --service-restart`（或菜单 `14`）。
- 卸载只删除服务定义和计划任务，不会删除 `data/`。
- Linux 服务日志：`journalctl --user -u easy-scrcpy`，以及 `data/logs/`。

## 3. 开发者：从源码运行

普通使用请直接用绿色包；本节只给开发、调试和二次开发。

### 3.1 环境要求

| 依赖 | 要求 | 说明 |
| --- | --- | --- |
| Node.js | ≥ 22.5（验证于 24.22） | 生产依赖只有一个 `ws` |
| adb | Platform-Tools | `PATH` 中，或 `ADB_BIN` 指定 |
| openssl | 可选 | 源码模式启用 HTTPS 时需要；绿色包不需要 |
| 浏览器 | Chrome / Edge 94+ | WebCodecs + H.264 |
| 设备 | 开发者选项 + USB 调试 | 状态必须是 `device` |

### 3.2 启动

```bash
cd /path/to/easyscrcpy        # 开发目录；部署实例在 /path/to/deployment
npm install                # 只是安装 ws
adb devices
npm start                  # 默认 8090；本机部署已占用时改用 18090
```

常用变体：

```bash
# 本机调试，关掉 HTTPS（127.0.0.1 已是 secure context）
SCRCPY_TLS=0 npm start

# 对局域网开放（HTTP / HTTPS 同端口；投屏使用 HTTPS，见 4.2）
SCRCPY_HOST=0.0.0.0 SCRCPY_TLS=1 npm start

# 临时换端口，避免和已有实例冲突
SCRCPY_PORT=18090 SCRCPY_TLS=0 npm start
```

源码模式与绿色包都默认使用**根路径 `/`**，监听 `127.0.0.1:8090`。
反代剥除 `/scrcpy` 前缀时转发到根路径；保留前缀时设置 `SCRCPY_BASE_PATH=/scrcpy`。
本机已经用服务占用 `8090` 时，开发请换端口（上面的变体）。
本机部署实例（绿色包布局 + 开机服务）见 [deploy.md](deploy.md)。

---

## 4. 页面使用

### 4.1 设备卡片

- 设备按 `adb devices` 的 `serial` 分组，组标题是序列号，副标题是型号 / Android 版本 /
  API / ABI；组右侧有「终端」按钮（全页同时只开一个终端）。
- 每块活动屏幕一张卡片（内置屏、HDMI、折叠屏副屏），可同时开多个。
- 卡片底部是控制栏，按钮从左到右：

| 按钮 | 作用 |
| --- | --- |
| 返回 / 主页 / 多任务 | 发送对应按键 |
| 电源 / 唤醒 | 电源键、点亮屏幕 |
| 音量 ＋ / － | 调节音量 |
| 键盘 | 弹出文本输入（仅 ASCII） |
| 截图 | 下载设备原始分辨率 PNG |
| 横屏 / 竖屏 | 切换方向（按钮文字随当前方向变化，Android 11+） |
| 全屏 | 浏览器全屏 |

- 页面顶部还有「⇔ 全宽」（整页宽度显示）和「↻ 刷新设备」（重新扫描设备与屏幕）。

### 4.2 鼠标与触摸

- 单击 = 点击；
- 按住拖动 = **实时拖动**（`DOWN` / `MOVE` / `UP` 逐事件下发），跟手；
- 长按 = 长按；
- 滚轮 = 上下滑；
- 右键 = 返回，中键 = 主页。

坐标以屏幕原始像素为准，服务端换算到视频坐标后写入 scrcpy control 消息。

### 4.3 工具栏

返回、主页、多任务、电源、唤醒、音量 ±、键盘文本、截图、横竖屏、全屏。
「键盘文本」只接受 ASCII 安全字符（中文请在设备端输入法输入）。

### 4.4 键盘快捷键

焦点在屏幕卡片上时：

| 按键 | 作用 |
| --- | --- |
| `Esc` | 返回 |
| `Home` | 主页 |
| 回车 | 确认 |
| `Backspace` / `Delete` | 删除 |
| 方向键 | DPAD |
| `+` / `-` | 音量 |

### 4.5 截图

- 通过 `adb exec-out screencap -p` 抓取**设备原始分辨率** PNG，浏览器直接下载。
- 非默认屏幕会带上 `dumpsys display` 里的 64 位物理 display token（`screencap -d`）。
  老 Android 上非主屏截图会明确报错，投屏本身不受影响。

### 4.6 横竖屏

- 卡片按钮在「⟳ 横屏 / ⟲ 竖屏」之间切换；进入横屏时会临时关闭手机自动旋转，
  切回竖屏时还原进入前的设置。
- 底层命令：横屏 `wm user-rotation lock 1` + `wm fixed-to-user-rotation enabled`；
  竖屏 `wm user-rotation lock 0`；需要恢复自动旋转时用接口传 `orientation: "auto"`
  （`wm user-rotation free` → `fixed-to-user-rotation default` → 打开自动旋转）。
- 依赖 Android 11+ 的 `wm user-rotation`；当前应用锁定方向时，下发成功也可能不生效，
  页面会提示。

### 4.7 设备终端

- 每台设备分组右侧「终端」打开 xterm.js，直连**设备端** shell：
  `adb -s <serial> shell -tt 'stty cols C rows R; export TERM=xterm-256color; exec sh'`。
- 它**不是电脑的 webshell**：本机不经过 `sh` / `bash`，不执行任何本地命令；
  序列号必须来自当前在线的 adb 设备。
- 同设备多个观众共享**同一个会话与回滚缓冲**；面板可拖动宽度，
  「适配」重新 `stty` 并同步 pty 尺寸，「重开」重启会话，「清屏」只清本地。
- 没有观众时暂停读取 adb stdout，空闲 10 分钟后回收；默认最多 6 个会话，
  单次输入上限 256 KB，输出超过 4 MB/s 时短暂暂停而不丢字节。
- 维护者可用 `SCRCPY_SHELL=0` 整体关闭终端。

---

## 5. 团队访问

### 5.1 局域网访问

启动器菜单选 `3` 打开「允许局域网访问」，启动后会打印：

```text
本机:   http://127.0.0.1:8090/
局域网: https://192.168.1.23:8090/
```

同事打开 `https://<你的IP>:8090/`，浏览器会提示「您的连接不是私密连接」：

1. 点「高级」；
2. 点「继续前往 192.168.x.x（不安全）」；
3. 页面正常加载，投屏可用。

这是**一张自签证书**，只在本机 / 局域网使用。项目不生成 CA，也不提供 CA 下载或
安装步骤：每个新浏览器（或本机 IP 变化导致证书重签后）都会再提示一次，点
「高级 → 继续前往」即可。

> **局域网访问必须用 HTTPS**（`https://` 开头）。`http://<IP>` 不是浏览器的 secure
> context，浏览器不会暴露 WebCodecs，页面会提示你改用 HTTPS。

### 5.2 访问口令

- 启动器菜单 `9` 设置口令（留空会随机生成），配置写入 `data/launcher.json`（0600）。
- 源码模式用 `SCRCPY_PASSWORD`。
- 启用后，页面、接口和两条 WebSocket 都要求登录；登录页是纯表单，
  Cookie 是 HttpOnly + HMAC 签名，**服务重启后需要重新登录**。
- 登录失败按 TCP 对端 IP 限速（5 分钟 8 次）。

### 5.3 只读模式

- 启动器菜单 `10` 切换，或 `SCRCPY_READONLY=1`。
- 所有人都只能看：点击、按键、横竖屏、设备终端全部在**服务端**拦截，
  前端按钮同步置灰，不只是隐藏入口。

### 5.4 域名与反代

- Host 只接受 IP、`localhost`、`*.local` 或 `SCRCPY_ALLOWED_HOSTS` 里的域名，
  用来挡 DNS rebinding；用自定义域名访问时记得加进去。
- 放在 Caddy / Nginx 后面：后端监听回环并关掉自带 TLS，由反代提供可信 HTTPS；
  外部可以保留 `/scrcpy` 前缀，剥掉后转发到后端根路径。只有反代**不剥前缀**时
  才需要设置 `SCRCPY_BASE_PATH`。
- 本机现有部署示例见 [deploy.md](deploy.md)。

> 这是团队共享口令，没有账号、角色和审计；长期多人使用建议在反代上加认证。

---

## 6. 常见问题

**局域网打开没有画面，提示“浏览器禁用了 WebCodecs”**
必须用 `https://<IP>:8090/`，并在证书警告页点「高级 → 继续前往」。
`http://<IP>` 不是 secure context，不会有画面。

**提示证书不安全 / 不是私密连接**
正常现象（自签证书）。点「高级 → 继续前往」即可；项目不提供 CA，也不会修改系统信任库。

**菜单 8 看不到设备，但手机已经连接**
先看它打印的 `adb version` 和 `devices -l` 输出：

- 有 `List of devices attached` 但没有设备行：USB 驱动或授权问题。Windows 安装手机
  厂商 USB 驱动，Linux 安装 `android-udev-rules`；手机上「撤销 USB 调试授权」后重新
  插拔并允许。
- 显示 `unauthorized`：在手机弹窗点「允许」。
- 完全没有输出或报错：用包内的 adb 手动执行（路径按实际解压位置替换）：

```text
tools\adb.exe version
tools\adb.exe devices -l
```

仍不行时先 `tools\adb.exe kill-server`，再重新选择菜单 8。ADB 服务也可能被
Android Studio 等其它工具占用，必要时关掉它们再试。

**Windows 提示“已保护你的电脑”**
点「更多信息 → 仍要运行」。程序未做代码签名，这是 SmartScreen 的默认行为。

**macOS 提示“无法验证开发者”或“已损坏”**
右键 `launcher` →「打开」；或执行 `xattr -dr com.apple.quarantine .`。
仍被拦截时到「系统设置 → 隐私与安全性」点「仍要打开」。

**外接屏截图失败**
`screencap -d` 需要 `dumpsys display` 里的 64 位物理 display token（Android 12+）。
旧系统只能截主屏，投屏本身不受影响。

**横竖屏点了没反应**
需要 Android 11+ 的 `wm user-rotation`；当前应用锁定方向时也会拒绝切换。

**终端里 `top` / `vi` 的窗口大小不跟着变**
adb 没有 resize 协议，只能在空闲时写 `stty`；全屏程序会吞掉这条命令。
点「适配」可强制同步一次。

**中文无法输入**
文本注入只允许 ASCII。请在设备端切换输入法直接输入。

**端口被占用**
启动器会自动向后找空闲端口并打印实际端口；团队部署建议在
`data/launcher.json` 固定一个端口。

**装了开机服务，改了端口 / 局域网 / 口令没生效**
菜单里修改会自动重启服务；如果直接编辑 `data/launcher.json`，执行
`launcher --service-restart`（或菜单 `14`）。

**Linux 重启后服务没有自动起来**
systemd 用户服务默认要等用户登录。执行 `loginctl enable-linger $USER` 后，
未登录也会在开机时启动。

**Windows 的“开机服务”和 Windows 服务有什么区别**
绿色包用的是“登录时启动”的计划任务：不需要管理员，但只有用户登录后才运行；
停止/卸载用菜单 `12` 或 `launcher --uninstall-service`，不会删除 `data/`。

**Windows 局域网访问超时 / 打不开**
首次以局域网模式启动时，Windows 防火墙可能询问是否允许 `node.exe` 访问网络。
误点「取消」后到「Windows 安全中心 → 防火墙和网络保护 → 允许应用通过防火墙」放行，
或临时关闭防火墙测试。启动器本身不联网，监听网络的是内置的 Node。

**关掉启动器窗口后，端口还在被占用**
直接关控制台窗口可能不会触发正常退出。重新打开启动器选 `7` 停止服务
（`data/launcher.pid` 指向残留进程）。

**和 Android Studio 的 adb 打架**
两者会争抢 5037 上的 adb server。绿色包用内置 adb；源码模式可用 `ADB_BIN`
指定版本，必要时先 `adb kill-server`。

**多观众时新窗口要等一会儿才有画面**
预期行为：先回放最近 GOP，缓存过期则请求新的 IDR，通常 100–200 ms 出画。

**换了网络 / IP 后证书报错**
启动器会自动检测 SAN 并重签；源码模式可删除 `data/tls/` 后重启。

---

## 7. 已知限制

- 只支持 **H.264**（`video_codec=h264`），不支持 H.265 / AV1。
- **无音频**，不支持录制 / 回放。
- **鉴权只有一个共享口令（可选）**，没有账号、角色与审计；多人长期使用建议配合反代认证。
- 浏览器只在 Chromium 内核（Chrome / Edge）验证；Safari / Firefox 不保证可用。
- 文本注入仅 ASCII；剪贴板、文件传输、应用安装等 scrcpy 高级功能未实现。
- 每块屏幕一个 scrcpy-server 实例，设备多、屏幕多时 adb 与编码器会成为瓶颈。
- 旋转、外接屏截图依赖较新的 Android（11+ / 12+）。
- Windows / macOS 二进制未签名；macOS 未公证。
- Windows 的“开机服务”是登录时启动的计划任务，不是系统级 Windows 服务。
- 绿色包没有自动更新；升级需替换文件夹（`data/` 可保留）。
- Linux 包依赖 glibc，不适用于 Alpine / musl。

---

## 8. 安全提醒

- 默认**没有登录**，且只监听 `127.0.0.1`。一旦允许局域网访问，建议同时设置口令；
  只演示、不想让人操作时打开只读模式。
- 能访问端口的人就能完整操作手机、拿到设备 shell——请只在本机或局域网使用，
  不要把端口映射到公网；远程访问走 VPN。
- 设备终端只执行 `adb shell`，不提供任何本机命令入口。
- 自签证书私钥在 `data/tls/server.key`（0600），只用于本服务；本机 IP 变化后自动重签。
