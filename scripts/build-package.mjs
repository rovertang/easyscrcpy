#!/usr/bin/env node
/**
 * 构建绿色包（Windows / Linux / macOS）。
 *
 * 产物结构：
 *   easy-scrcpy-<版本>-<平台>/
 *     ├─ launcher[.exe]      启动器（Go，单文件）
 *     ├─ runtime/node[.exe]  官方 Node 运行时
 *     ├─ tools/adb[.exe]     adb（取自 scrcpy 官方发布包）
 *     ├─ app/                服务端与前端
 *     ├─ data/               首次运行时生成（配置、证书、日志）
 *     └─ 使用说明.txt
 *
 * 用法：
 *   node scripts/build-package.mjs                 # 构建全部目标
 *   node scripts/build-package.mjs linux-x64       # 只构建指定目标
 *   node scripts/build-package.mjs win-x64 linux-x64
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const NODE_VERSION = '24.22.3';
const SCRCPY_VERSION = '5.0.1';
const ICON_ICO = path.join(ROOT, 'build', 'icon.ico');
const ICON_ICNS = path.join(ROOT, 'build', 'icon.icns');
const MAC_APP_NAME = '易镜.app';

const CACHE = path.join(ROOT, '.toolchain', 'downloads');
const EXTRACT = path.join(ROOT, '.toolchain', 'extract');
const DIST = path.join(ROOT, 'dist');

const DOWNLOADS = {
  nodeLinux: `https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz`,
  nodeWin: `https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-win-x64.zip`,
  nodeMacArm: `https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-darwin-arm64.tar.gz`,
  nodeMacX64: `https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-darwin-x64.tar.gz`,
  scrcpyLinux: `https://github.com/Genymobile/scrcpy/releases/download/v${SCRCPY_VERSION}/scrcpy-linux-x86_64-v${SCRCPY_VERSION}.tar.gz`,
  scrcpyWin: `https://github.com/Genymobile/scrcpy/releases/download/v${SCRCPY_VERSION}/scrcpy-win64-v${SCRCPY_VERSION}.zip`,
  scrcpyMacArm: `https://github.com/Genymobile/scrcpy/releases/download/v${SCRCPY_VERSION}/scrcpy-macos-aarch64-v${SCRCPY_VERSION}.tar.gz`,
};

const TARGETS = {
  'linux-x64': {
    label: 'Linux x86_64',
    goos: 'linux',
    goarch: 'amd64',
    nodeArchive: DOWNLOADS.nodeLinux,
    nodeMember: `node-v${NODE_VERSION}-linux-x64/bin/node`,
    nodeDest: 'runtime/node',
    adbArchive: DOWNLOADS.scrcpyLinux,
    adbMembers: [[`scrcpy-linux-x86_64-v${SCRCPY_VERSION}/adb`, 'tools/adb']],
    archive: 'tar.gz',
  },
  'win-x64': {
    label: 'Windows x64',
    goos: 'windows',
    goarch: 'amd64',
    nodeArchive: DOWNLOADS.nodeWin,
    nodeMember: `node-v${NODE_VERSION}-win-x64/node.exe`,
    nodeDest: 'runtime/node.exe',
    adbArchive: DOWNLOADS.scrcpyWin,
    adbMembers: [
      [`scrcpy-win64-v${SCRCPY_VERSION}/adb.exe`, 'tools/adb.exe'],
      [`scrcpy-win64-v${SCRCPY_VERSION}/AdbWinApi.dll`, 'tools/AdbWinApi.dll'],
      [`scrcpy-win64-v${SCRCPY_VERSION}/AdbWinUsbApi.dll`, 'tools/AdbWinUsbApi.dll'],
    ],
    archive: 'zip',
  },
  'darwin-arm64': {
    label: 'macOS Apple Silicon',
    goos: 'darwin',
    goarch: 'arm64',
    nodeArchive: DOWNLOADS.nodeMacArm,
    nodeMember: `node-v${NODE_VERSION}-darwin-arm64/bin/node`,
    nodeDest: 'runtime/node',
    adbArchive: DOWNLOADS.scrcpyMacArm,
    adbMembers: [[`scrcpy-macos-aarch64-v${SCRCPY_VERSION}/adb`, 'tools/adb']],
    archive: 'tar.gz',
  },
  'darwin-x64': {
    label: 'macOS Intel',
    goos: 'darwin',
    goarch: 'amd64',
    nodeArchive: DOWNLOADS.nodeMacX64,
    nodeMember: `node-v${NODE_VERSION}-darwin-x64/bin/node`,
    nodeDest: 'runtime/node',
    adbArchive: DOWNLOADS.scrcpyMacArm,
    adbMembers: [[`scrcpy-macos-aarch64-v${SCRCPY_VERSION}/adb`, 'tools/adb']],
    archive: 'tar.gz',
  },
};

function log(message) {
  console.log('[package] ' + message);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} 失败（退出码 ${result.status}）`);
  }
}

function download(url, dest) {
  return new Promise((resolve, reject) => {
    if (fs.existsSync(dest) && fs.statSync(dest).size > 1024) {
      log(`使用缓存 ${path.basename(dest)}`);
      resolve(dest);
      return;
    }
    log(`下载 ${url}`);
    fetch(url)
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        await fsp.mkdir(path.dirname(dest), { recursive: true });
        const tmp = dest + '.part';
        const file = fs.createWriteStream(tmp);
        const body = res.body;
        for await (const chunk of body) {
          if (!file.write(chunk)) {
            await new Promise((done) => file.once('drain', done));
          }
        }
        await new Promise((done, fail) => file.end((err) => (err ? fail(err) : done())));
        await fsp.rename(tmp, dest);
        resolve(dest);
      })
      .catch(reject);
  });
}

function extractArchive(archive) {
  const name = path.basename(archive).replace(/\.(tar\.gz|tar\.xz|zip)$/, '');
  const dest = path.join(EXTRACT, name);
  const marker = path.join(dest, '.extracted');
  if (fs.existsSync(marker)) return dest;
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  if (archive.endsWith('.zip')) {
    const python = spawnSync('python3', ['-m', 'zipfile', '-e', archive, dest], { stdio: 'inherit' });
    if (python.status !== 0) {
      throw new Error('解压 zip 失败：需要 python3 或 unzip');
    }
  } else {
    run('tar', ['-xf', archive, '-C', dest]);
  }
  fs.writeFileSync(marker, '');
  return dest;
}

async function ensureArchive(url) {
  const file = path.join(CACHE, path.basename(new URL(url).pathname));
  await download(url, file);
  return extractArchive(file);
}

function findGo() {
  const local = path.join(ROOT, '.toolchain', 'go', 'bin', 'go');
  if (fs.existsSync(local)) return local;
  const probe = spawnSync('go', ['version'], { encoding: 'utf8' });
  if (probe.status === 0) return 'go';
  return '';
}

async function ensureGo() {
  let goBin = findGo();
  if (goBin) return goBin;

  const goVersion = '1.27.4';
  const archive = path.join(CACHE, `go${goVersion}.linux-amd64.tar.gz`);
  await download(`https://go.dev/dl/go${goVersion}.linux-amd64.tar.gz`, archive);
  const tmp = path.join(ROOT, '.toolchain', 'go-tmp');
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  run('tar', ['-xzf', archive, '-C', tmp]);
  fs.rmSync(path.join(ROOT, '.toolchain', 'go'), { recursive: true, force: true });
  fs.renameSync(path.join(tmp, 'go'), path.join(ROOT, '.toolchain', 'go'));
  fs.rmSync(tmp, { recursive: true, force: true });
  return path.join(ROOT, '.toolchain', 'go', 'bin', 'go');
}

function copyFile(src, dest, mode) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
  if (mode !== undefined) fs.chmodSync(dest, mode);
}

function copyDir(src, dest, filter = () => true) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (!filter(from, entry)) continue;
    if (entry.isDirectory()) copyDir(from, to, filter);
    else if (entry.isFile()) copyFile(from, to);
  }
}

function usageText(target) {
  const isWin = target.goos === 'windows';
  const launcher = isWin ? 'launcher.exe' : './launcher';
  const runHint = isWin
    ? 'launcher.exe'
    : target.goos === 'darwin' ? '「易镜.app」（或在终端运行 ./launcher）' : './launcher';
  const family = target.label;
  const notes = isWin
    ? `Windows 首次运行若出现「Windows 已保护你的电脑」，点「更多信息」→「仍要运行」。
这是未签名程序的正常提示；程序不联网、不安装服务、不写注册表。
启动器已带图标和版本信息：右键 launcher.exe →「属性」→「详细信息」可以看到。`
    : target.goos === 'darwin'
      ? `macOS 提示「无法验证开发者」时：右键「易镜.app」→「打开」→「打开」；
或者在该目录执行：xattr -dr com.apple.quarantine .
首次双击 .app 时，系统会询问是否允许它控制「Terminal」，点「好」即可——
启动器是终端菜单，需要借助 Terminal 显示。
程序未签名，因为它只是本地工具，没有做 Apple 公证。`
      : `如果提示没有执行权限：chmod +x launcher
本包适用于 glibc 的 Linux x86_64（Ubuntu / Debian / RHEL 等）。`;

  return `易镜 EasyScrcpy v${VERSION}（${target.label}）

一、开始使用
1. 手机开启「开发者选项」和「USB 调试」，用数据线连接电脑，在手机弹窗中点「允许」。
2. 运行 ${runHint}，选择 1「启动投屏」。
3. 启动器会自动打开浏览器；如果没有打开，手动访问 http://127.0.0.1:8090/ 。
4. 没有画面/没有设备时，先选 8「检查手机连接」，确认 adb devices 状态是 device。

${notes}

二、让局域网里的同事访问
在菜单里选择 3「允许局域网访问」，启动后按提示的地址访问（https://<你的IP>:8090/）。
首次访问会提示「证书不安全 / 不是私密连接」，点「高级」→「继续前往」即可。
这是本地自签证书，只在局域网内使用，不会上传任何数据。

如果只想让同事看、不允许操作：菜单 9 设置访问口令，菜单 10 打开只读模式。
只读模式下所有人（包括持有口令的人）都不能点击、按键或打开设备终端。

三、非交互启动（适合做成快捷方式或服务器）
  ${launcher} --start                       前台启动，Ctrl+C 停止
  ${launcher} --start --lan                 允许局域网访问
  ${launcher} --start --no-browser          不自动打开浏览器
  ${launcher} --start --lan --no-browser    典型的团队/服务器用法
  ${launcher} --status                      查看状态
  ${launcher} --stop                        停止服务
  ${launcher} --doctor                      检查 adb 与手机连接

四、安装为开机服务（可选）
- 方式一：启动器菜单 11 安装、12 卸载、13 状态、14 重启。
- 方式二：命令行：
  ${launcher} --install-service             安装并启动
  ${launcher} --service-status              查看状态
  ${launcher} --service-stop                停止
  ${launcher} --service-restart             重启（改端口/局域网/口令后执行）
  ${launcher} --uninstall-service           卸载（保留 data/）
- Linux：systemd 用户服务，登录后启动；未登录也要开机启动时执行
  loginctl enable-linger $USER
- macOS：LaunchAgent，登录后启动。Windows：计划任务，登录时启动（不是 Windows 服务）。
- 卸载服务不会删除 data/ 里的证书、配置和日志。

五、页面操作速查
- 单击 = 点击；按住拖动 = 实时拖动；长按 = 长按；滚轮 = 上下滑；右键 = 返回。
- 工具栏：返回、主页、多任务、电源、唤醒、音量 ±、键盘文本、截图、横竖屏、全屏。
- 键盘（焦点在屏幕卡片上）：Esc 返回、Home 主页、回车确认、方向键 DPAD、+/- 音量。
- 「终端」打开的是设备端 adb shell，不是电脑 shell；同一设备的多人共享会话。
- 文本注入只支持 ASCII，中文请在设备输入法里直接输入。
- 「截图」下载设备原始分辨率 PNG；外接屏截图需要 Android 12+。

六、数据与日志
  data/launcher.json   配置（端口、局域网、自动打开浏览器、口令、只读）
  data/logs/           服务日志
  data/tls/            本地 HTTPS 证书（首次启动自动生成）

七、卸载与升级
- 卸载：装过开机服务先选菜单 12 卸载；然后删除整个文件夹（data/ 会一起删除，
  需要保留就先备份）。不写注册表、不写系统目录。
- 升级：用新包替换旧文件夹；把旧的 data/ 拷回去可保留配置、口令和证书。

八、常见问题
- 局域网没画面：必须用 https://，并在证书警告页点「高级 → 继续前往」。
- unauthorized：在手机上点「允许」；Windows 装厂商 USB 驱动，Linux 装 android-udev-rules。
- SmartScreen / Gatekeeper：点「更多信息 → 仍要运行」/ 右键「打开」。
- 端口冲突：启动器会自动换端口并打印实际地址。
- 装了服务但改了设置没生效：执行 ${launcher} --service-restart。
- 完整说明见本目录「使用说明-完整版.md」。

系统要求：${family}；手机建议 Android 8.0+；浏览器 Chrome / Edge 94+。
`;
}

function thirdPartyText() {
  return `第三方组件

- 易镜 EasyScrcpy 本体：Apache-2.0，许可证全文见本目录 LICENSE
- scrcpy-server ${SCRCPY_VERSION}（Apache-2.0，Genymobile / Romain Vimont）
  https://github.com/Genymobile/scrcpy
  完整许可证：app/vendor/scrcpy/LICENSE
- adb（Android SDK Platform-Tools，取自 scrcpy 官方发布包，Apache-2.0）
  https://developer.android.com/tools/releases/platform-tools
- Node.js ${NODE_VERSION}（MIT）
  https://nodejs.org
  完整许可证：third-party/node-LICENSE.txt
- ws 8.23.0（MIT）
  https://github.com/websockets/ws
  完整许可证：app/node_modules/ws/LICENSE
- xterm.js（MIT）
  https://github.com/xtermjs/xterm.js
  完整许可证：app/public/assets/vendor/xterm/LICENSE

本包不修改上述组件的许可条款；分发时请保留本文件与各许可证全文。
`;
}

async function ensureWinres(goBin) {
  const local = path.join(ROOT, '.toolchain', 'bin', process.platform === 'win32' ? 'go-winres.exe' : 'go-winres');
  if (fs.existsSync(local)) return local;
  const probe = spawnSync('go-winres', ['--help'], { stdio: 'ignore' });
  if (probe.status === 0) return 'go-winres';
  log('安装 go-winres（生成 Windows 图标/版本资源）…');
  try {
    fs.mkdirSync(path.dirname(local), { recursive: true });
    run(goBin, ['install', 'github.com/tc-hib/go-winres@latest'], {
      env: {
        ...process.env,
        GOBIN: path.dirname(local),
        GOPATH: path.join(ROOT, '.toolchain', 'gopath'),
        GOPROXY: process.env.GOPROXY || 'https://goproxy.cn,direct',
      },
    });
  } catch (error) {
    log('go-winres 安装失败：' + error.message);
  }
  return fs.existsSync(local) ? local : '';
}

function macInfoPlist() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key><string>zh_CN</string>
  <key>CFBundleDisplayName</key><string>易镜</string>
  <key>CFBundleExecutable</key><string>launcher</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundleIdentifier</key><string>com.easyscrcpy.mirror</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>易镜</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${VERSION}</string>
  <key>CFBundleVersion</key><string>${VERSION}</string>
  <key>LSMinimumSystemVersion</key><string>11.0</string>
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
`;
}

async function buildTarget(id) {
  const target = TARGETS[id];
  if (!target) throw new Error(`未知目标：${id}`);

  log(`===== ${id}（${target.label}）=====`);
  const outName = `easy-scrcpy-v${VERSION}-${id}`;
  const outDir = path.join(DIST, outName);
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  // 1. 启动器
  const goBin = await ensureGo();
  const launcherName = target.goos === 'windows' ? 'launcher.exe' : 'launcher';

  if (target.goos === 'windows') {
    const winres = await ensureWinres(goBin);
    if (winres) {
      log('生成 Windows 图标 / 版本资源…');
      run(winres, [
        'simply',
        '--arch', target.goarch === 'amd64' ? 'amd64' : target.goarch,
        '--out', 'rsrc',
        '--icon', ICON_ICO,
        '--manifest', 'cli',
        '--product-name', '易镜',
        '--file-description', '易镜启动器',
        '--file-version', VERSION,
        '--product-version', VERSION,
        '--original-filename', 'launcher.exe',
        '--copyright', 'Apache-2.0',
      ], { cwd: path.join(ROOT, 'launcher') });
    } else if (fs.existsSync(path.join(ROOT, 'launcher', 'rsrc_windows_amd64.syso'))) {
      log('⚠ 没有 go-winres，使用仓库里预生成的 rsrc_windows_amd64.syso');
    } else {
      throw new Error('缺少 go-winres，且没有预生成的 rsrc_windows_amd64.syso');
    }
  }

  log('编译启动器…');
  run(goBin, [
    'build', '-trimpath',
    '-ldflags', `-s -w -X main.version=${VERSION}`,
    '-o', path.join(outDir, launcherName),
    '.',
  ], {
    cwd: path.join(ROOT, 'launcher'),
    env: { ...process.env, GOOS: target.goos, GOARCH: target.goarch, CGO_ENABLED: '0' },
  });
  if (target.goos !== 'windows') fs.chmodSync(path.join(outDir, launcherName), 0o755);

  // macOS：包一层 .app，Finder 里才有图标；双击后由启动器自动拉起 Terminal。
  if (target.goos === 'darwin') {
    log('生成 macOS .app…');
    const appDir = path.join(outDir, MAC_APP_NAME, 'Contents');
    fs.mkdirSync(path.join(appDir, 'MacOS'), { recursive: true });
    fs.mkdirSync(path.join(appDir, 'Resources'), { recursive: true });
    copyFile(path.join(outDir, launcherName), path.join(appDir, 'MacOS', 'launcher'), 0o755);
    copyFile(ICON_ICNS, path.join(appDir, 'Resources', 'AppIcon.icns'));
    fs.writeFileSync(path.join(appDir, 'Info.plist'), macInfoPlist(), 'utf8');
    fs.writeFileSync(path.join(appDir, 'PkgInfo'), 'APPL????');
  }

  // 2. Node 运行时
  log('准备 Node 运行时…');
  const nodeExtract = await ensureArchive(target.nodeArchive);
  copyFile(path.join(nodeExtract, target.nodeMember), path.join(outDir, target.nodeDest), 0o755);
  // Node 的 MIT 许可证全文随包提供（归档根目录与解压目录可能差一层）。
  copyFile(
    path.join(nodeExtract, target.nodeMember.split('/')[0], 'LICENSE'),
    path.join(outDir, 'third-party', 'node-LICENSE.txt'),
  );

  // 3. adb
  log('准备 adb…');
  const adbExtract = await ensureArchive(target.adbArchive);
  for (const [member, dest] of target.adbMembers) {
    copyFile(path.join(adbExtract, member), path.join(outDir, dest), 0o755);
  }
  if (id === 'linux-x64') {
    const probe = spawnSync(path.join(outDir, 'tools/adb'), ['version'], { encoding: 'utf8' });
    if (probe.status !== 0) {
      throw new Error('内置 adb 无法运行：' + (probe.stderr || probe.stdout));
    }
  }

  // 4. 应用本体
  log('复制应用…');
  const appDir = path.join(outDir, 'app');
  fs.mkdirSync(appDir, { recursive: true });
  for (const file of ['server.mjs', 'package.json', 'package-lock.json']) {
    copyFile(path.join(ROOT, file), path.join(appDir, file));
  }
  copyDir(path.join(ROOT, 'src'), path.join(appDir, 'src'));
  copyDir(path.join(ROOT, 'public'), path.join(appDir, 'public'));
  copyDir(path.join(ROOT, 'node_modules', 'ws'), path.join(appDir, 'node_modules', 'ws'));
  fs.mkdirSync(path.join(appDir, 'vendor', 'scrcpy'), { recursive: true });
  for (const file of ['scrcpy-server', 'VERSION', 'LICENSE']) {
    copyFile(path.join(ROOT, 'vendor', 'scrcpy', file), path.join(appDir, 'vendor', 'scrcpy', file));
  }

  // 5. 文档与许可证
  copyFile(path.join(ROOT, 'LICENSE'), path.join(outDir, 'LICENSE'));
  copyFile(path.join(ROOT, 'LICENSE'), path.join(appDir, 'LICENSE'));
  fs.writeFileSync(path.join(outDir, '使用说明.txt'), usageText(target), 'utf8');
  // 完整使用说明随包分发；包内没有开发文档，去掉指向仓库的相对链接。
  const usageFull = fs.readFileSync(path.join(ROOT, 'docs', 'usage.md'), 'utf8')
    .replace(
      /开发、构建、部署流程见 \[deploy\.md\]\(deploy\.md\)、\[build\.md\]\(build\.md\) 和仓库根目录的 \[README\]\(\.\.\/README\.md\)。/,
      '绿色包用户看本文即可；开发、构建与部署文档随源码仓库提供。',
    )
    .replace(/\[deploy\.md\]\(deploy\.md\)/g, '`deploy.md`（随源码仓库提供）')
    .replace(/\[build\.md\]\(build\.md\)/g, '`build.md`（随源码仓库提供）');
  fs.writeFileSync(path.join(outDir, '使用说明-完整版.md'), usageFull, { encoding: 'utf8', mode: 0o644 });
  fs.writeFileSync(path.join(outDir, 'THIRD-PARTY.txt'), thirdPartyText(), 'utf8');
  // 6. 打包
  const archiveName = `${outName}.${target.archive}`;
  const archivePath = path.join(DIST, archiveName);
  fs.rmSync(archivePath, { force: true });
  if (target.archive === 'zip') {
    const result = spawnSync('python3', ['-m', 'zipfile', '-c', archivePath, outName], {
      cwd: DIST,
      stdio: 'inherit',
    });
    if (result.status !== 0) throw new Error('创建 zip 失败');
  } else {
    run('tar', ['czf', archivePath, '-C', DIST, outName]);
  }

  fs.rmSync(outDir, { recursive: true, force: true });

  const size = fs.statSync(archivePath).size;
  const sum = crypto.createHash('sha256').update(fs.readFileSync(archivePath)).digest('hex');
  log(`完成 ${archiveName}  ${(size / 1048576).toFixed(1)} MB`);
  log(`sha256 ${sum}`);
  return { archivePath, size, sum };
}

function writeChecksums() {
  const files = fs.readdirSync(DIST)
    .filter((name) => /\.(tar\.gz|zip)$/.test(name))
    .sort();
  const lines = files.map((name) => {
    const sum = crypto.createHash('sha256')
      .update(fs.readFileSync(path.join(DIST, name))).digest('hex');
    return `${sum}  ${name}`;
  });
  fs.writeFileSync(path.join(DIST, 'SHA256SUMS.txt'), lines.join('\n') + '\n', 'utf8');
  return lines.length;
}

async function main() {
  const args = process.argv.slice(2);
  const ids = args.length ? args : Object.keys(TARGETS);
  for (const id of ids) {
    if (!TARGETS[id]) {
      console.error(`未知目标 ${id}，可选：${Object.keys(TARGETS).join(', ')}`);
      process.exit(1);
    }
  }

  fs.mkdirSync(DIST, { recursive: true });
  fs.mkdirSync(CACHE, { recursive: true });
  fs.mkdirSync(EXTRACT, { recursive: true });

  const results = [];
  for (const id of ids) {
    results.push(await buildTarget(id));
  }

  console.log('\n构建结果：');
  for (const item of results) {
    console.log(`  ${item.archivePath}\n    ${(item.size / 1048576).toFixed(1)} MB  sha256 ${item.sum}`);
  }
  const count = writeChecksums();
  log(`已更新 dist/SHA256SUMS.txt（${count} 个包）`);
}

main().catch((error) => {
  console.error('[package] 失败：', error);
  process.exit(1);
});
