# 本机部署（绿色包实例）

本机采用“开发 / 部署分离”：

| 路径 | 角色 | 内容 |
| --- | --- | --- |
| `~/Dev/easyscrcpy` | **开发目录** | 源码、启动器、脚本、测试、构建缓存、文档 |
| `~/Dev/web/scrcpy` | **部署目录** | 绿色包布局：`launcher` + `app/` + `runtime/` + `tools/` + `data/` + `dist/` |

部署目录不写代码，只由 `npm run deploy` 从开发目录构建并同步；运行数据 `data/` 和
发布产物 `dist/` 始终保留。

```text
~/Dev/web/scrcpy/
├─ launcher              # 启动器（服务安装、证书、日志、进程清理）
├─ app/                  # 服务端与前端
├─ runtime/node          # Node 运行时
├─ tools/adb             # adb
├─ data/                 # launcher.json、tls、logs、deployed.json
├─ dist/                 # 绿色包归档
├─ 使用说明.txt
├─ 使用说明-完整版.md
├─ THIRD-PARTY.txt
├─ LICENSE
└─ README.md             # 部署实例说明
```

## 1. 当前运行方式

由启动器安装为 systemd **用户**服务，启动器再拉起包内 Node：

```text
easy-scrcpy.service
  └─ launcher --start --no-browser
       └─ runtime/node app/server.mjs
```

| 项 | 值 |
| --- | --- |
| 服务管理 | systemd 用户服务 `easy-scrcpy.service` |
| 工作目录 | `~/Dev/web/scrcpy` |
| 监听 | `0.0.0.0:8090`，根路径 `/` |
| 本机访问 | <http://127.0.0.1:8090/> |
| 局域网访问 | `https://<本机IP>:8090/`（自签证书，点「高级 → 继续前往」） |
| 反代入口 | Caddy `/scrcpy/*` → `127.0.0.1:8090`（剥前缀） |
| 配置 | `data/launcher.json`（当前 `lan=true`、`port=8090`、`openBrowser=false`） |
| 日志 | `data/logs/`；systemd：`journalctl --user -u easy-scrcpy` |

服务单元：`~/.config/systemd/user/easy-scrcpy.service`，由
`~/Dev/web/scrcpy/launcher --install-service` 生成。旧单元已停用并备份到
`~/.config/systemd/user/legacy-backup-20261123/`。

常用服务命令：

```bash
cd ~/Dev/web/scrcpy
./launcher --service-status
./launcher --service-restart
./launcher --service-stop
./launcher --uninstall-service      # 保留 data/

systemctl --user status easy-scrcpy
journalctl --user -u easy-scrcpy -n 100 --no-pager
```

> Linux 用户服务默认在登录后启动；希望未登录也开机启动时执行
> `loginctl enable-linger $USER`。

重新安装服务会重写单元文件。部署相关的环境变量（`SCRCPY_PUBLIC_HTTPS_URL`、
`SCRCPY_ALLOWED_HOSTS`、`SCRCPY_TLS_HOSTS`、`SCRCPY_SESSION_HOURS`、`SCRCPY_TITLE`）
只在执行 `--install-service` 的 shell 里存在时才写入单元，不设置就不写；
重新安装时请带着需要的变量执行，例如：

```bash
cd ~/Dev/web/scrcpy
SCRCPY_PUBLIC_HTTPS_URL=https://<反代域名>/scrcpy/ ./launcher --install-service
```

> 不设置 `SCRCPY_PUBLIC_HTTPS_URL` 时，HTTP 入口的提示横幅只给出本机
> `https://<局域网IP>:<端口>/`，不会出现任何外部域名。反代入口剥掉前缀即可，
> 不需要为它设置这个变量。

## 2. 更新部署实例

### 2.1 标准流程

```bash
cd ~/Dev/easyscrcpy
git pull                  # 拉取别人的改动
npm install               # 依赖有变化时
npm run test:http         # 免设备回归

npm run deploy:restart    # 构建 linux 包 → 同步 → 重启服务
curl -s http://127.0.0.1:8090/healthz
```

其他变体：

```bash
npm run deploy            # 只构建 + 同步，不重启
npm run deploy:dist       # 构建 + 同步 + 把 dist/ 归档到部署目录
SKIP_BUILD=1 npm run deploy:restart   # 复用 dist/ 里最新的包，只同步 + 重启
```

`scripts/deploy-local.sh` 的行为：

1. `node scripts/build-package.mjs linux-x64` 构建 Linux 绿色包；
2. 解包到临时目录；
3. `rsync --delete` 到部署目录，**锚定排除** `/data/`、`/dist/`、`/README.md`；
4. 写入 `data/deployed.json`（版本、时间、commit、分支、是否含未提交改动）；
5. `RESTART=1` 时执行 `launcher --service-restart`。

因为模块在服务启动时加载，**改了 `src/` 必须重启**；只改前端资源时刷新页面即可，
但推荐统一用 `deploy:restart`。

### 2.2 手动同步（不用脚本）

```bash
cd ~/Dev/easyscrcpy
node scripts/build-package.mjs linux-x64
rm -rf /tmp/scrcpy-deploy && mkdir -p /tmp/scrcpy-deploy
tar xzf dist/easy-scrcpy-v*-linux-x64.tar.gz -C /tmp/scrcpy-deploy
rsync -a --delete --exclude='/data/' --exclude='/dist/' --exclude='/README.md' \
  /tmp/scrcpy-deploy/easy-scrcpy-v*-linux-x64/ ~/Dev/web/scrcpy/
~/Dev/web/scrcpy/launcher --service-restart
```

### 2.3 回滚

- 代码：checkout 旧提交，再 `npm run deploy:restart`；
- 绿色包：从 `dist/` 解出旧版本的包，停服务后覆盖运行时文件（保留 `data/`），再启动；
- 数据备份：

```bash
tar czf ~/scrcpy-data-$(date +%F).tar.gz -C ~/Dev/web/scrcpy data
```

## 3. 排障

```bash
systemctl --user status easy-scrcpy
journalctl --user -u easy-scrcpy -n 100 --no-pager
tail -f ~/Dev/web/scrcpy/data/logs/server-*.log
curl -s http://127.0.0.1:8090/healthz
ss -lntp | grep 8090
adb devices -l
```

| 现象 | 排查 |
| --- | --- |
| 启动失败：`Failed to connect to bus` | `export XDG_RUNTIME_DIR=/run/user/$(id -u)` 后再操作 |
| 改了配置没生效 | 菜单修改会自动重启；直接编辑 `data/launcher.json` 后执行 `launcher --service-restart` |
| 端口被占用 | `ss -lntp \| grep 8090`；停掉残留进程或改 `data/launcher.json` 的端口 |
| 页面 404 | 直连 8090 用根路径 `/`；`/scrcpy` 只应出现在 Caddy 外部 |
| 没有画面、提示 WebCodecs | 局域网必须 HTTPS；自签证书在告警页点「高级 → 继续前往」 |
| 证书报错 | 自签证书属正常；IP 变化会自动重签，必要时删 `data/tls/` 重启 |
| 没有设备 | `adb devices` 状态必须是 `device`；检查 USB 授权与 udev 规则 |
| 重启电脑后服务没起来 | `loginctl enable-linger $USER`（Linux 用户服务） |

## 4. 发布产物（dist/）

`dist/` 是绿色包的本地归档：

```bash
cd ~/Dev/easyscrcpy
npm run package
npm run deploy:dist
```

产物清单与 `SHA256SUMS.txt` 见 [release.md](release.md)。

## 5. 迁移记录（2026-11-23）

- `~/Dev/web/scrcpy` 从“源码运行布局”迁移为**绿色包布局**；
- 运行改由启动器管理：`easy-scrcpy.service` → `launcher --start --no-browser`；
- `data/` 原样保留（自签证书、日志、启动配置），新增 `data/launcher.json`；
- 旧的 `scrcpy.service` 已停止、禁用，单元与 override 备份到
  `~/.config/systemd/user/legacy-backup-20261123/`；
- 开发文件与构建缓存在 `~/Dev/easyscrcpy`，部署目录不再包含源码树。
