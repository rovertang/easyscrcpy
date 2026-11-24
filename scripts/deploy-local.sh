#!/usr/bin/env bash
# 构建 Linux 绿色包并部署到本机发布目录（默认 ~/Dev/web/scrcpy）。
#
# 发布目录是绿色包布局：
#   launcher  app/  runtime/  tools/  data/  dist/  README.md
# 同步时保留 data/、dist/、README.md，其余按包内容整体替换。
#
# 用法：
#   npm run deploy                 # 构建 + 同步
#   npm run deploy:restart         # 构建 + 同步 + 重启开机服务
#   npm run deploy:dist            # 构建 + 同步 + 归档 dist/
#   bash scripts/deploy-local.sh --restart --dist --no-build
#
# 环境变量：
#   DEPLOY_DIR   目标目录，默认 ~/Dev/web/scrcpy
#   RESTART      1 = 同步后用目标目录的 launcher 重启开机服务
#   WITH_DIST    1 = 把本仓库 dist/ 同步到目标目录
#   SKIP_BUILD   1 = 不重新构建，直接使用 dist/ 里最新的 linux-x64 包
set -euo pipefail

SRC=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
DEST=${DEPLOY_DIR:-$HOME/Dev/web/scrcpy}
RESTART=${RESTART:-0}
WITH_DIST=${WITH_DIST:-0}
SKIP_BUILD=${SKIP_BUILD:-0}

for arg in "$@"; do
  case "$arg" in
    --restart) RESTART=1 ;;
    --dist) WITH_DIST=1 ;;
    --no-build) SKIP_BUILD=1 ;;
    -h|--help)
      sed -n '2,22p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "未知参数：$arg（可用：--restart --dist --no-build --help）" >&2
      exit 2
      ;;
  esac
done

die() { echo "deploy: $*" >&2; exit 1; }

command -v rsync >/dev/null 2>&1 || die "需要 rsync（Debian/Ubuntu: apt install rsync）"
[ -f "$SRC/package.json" ] || die "不是开发仓库？找不到 $SRC/package.json"

if [ "$SKIP_BUILD" != "1" ]; then
  echo "deploy: 构建 linux-x64 绿色包…"
  (cd "$SRC" && node scripts/build-package.mjs linux-x64)
fi

ARCHIVE=$(ls -t "$SRC"/dist/easy-scrcpy-v*-linux-x64.tar.gz 2>/dev/null | head -1 || true)
[ -n "$ARCHIVE" ] || die "dist/ 里没有 linux-x64 包；先运行 npm run package 或去掉 --no-build"
[ -f "$ARCHIVE" ] || die "找不到 $ARCHIVE"

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
tar xzf "$ARCHIVE" -C "$TMP"
PKG=$(find "$TMP" -maxdepth 1 -mindepth 1 -type d | head -1)
[ -n "$PKG" ] && [ -f "$PKG/launcher" ] || die "压缩包结构异常：找不到 launcher"

mkdir -p "$DEST/data"
echo "deploy: $ARCHIVE → $DEST"

# 只替换包内容；data/、dist/、README.md 保留（锚定到目标根，避免误伤子目录）。
rsync -a --delete \
  --exclude='/data/' \
  --exclude='/dist/' \
  --exclude='/README.md' \
  "$PKG/" "$DEST/"

if [ "$WITH_DIST" = "1" ] && [ -d "$SRC/dist" ]; then
  mkdir -p "$DEST/dist"
  rsync -a "$SRC/dist/" "$DEST/dist/"
  echo "deploy: dist/ 已归档"
fi

# 记录本次同步的来源与版本，方便排查“发布目录跑的是哪一版”。
VERSION=$(node -p "require('$SRC/package.json').version" 2>/dev/null || echo unknown)
COMMIT=""
BRANCH=""
DIRTY=false
if git -C "$SRC" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  COMMIT=$(git -C "$SRC" rev-parse --short HEAD 2>/dev/null || true)
  BRANCH=$(git -C "$SRC" symbolic-ref --short -q HEAD 2>/dev/null || true)
  if ! git -C "$SRC" diff --quiet 2>/dev/null; then DIRTY=true; fi
fi
NOTE=""
if [ -z "$COMMIT" ]; then
  NOTE="（未启用 git）"
elif [ "$DIRTY" = "true" ]; then
  NOTE="，含未提交改动"
fi
cat > "$DEST/data/deployed.json" <<EOF
{
  "version": "$VERSION",
  "commit": "$COMMIT",
  "branch": "$BRANCH",
  "dirty": $DIRTY,
  "deployedAt": "$(date -Iseconds)",
  "source": "$SRC"
}
EOF
echo "deploy: 已部署 v$VERSION$NOTE"

if [ "$RESTART" = "1" ]; then
  [ -x "$DEST/launcher" ] || die "目标目录缺少 launcher，无法重启服务"
  if ! "$DEST/launcher" --service-restart; then
    echo "deploy: 重启失败；如果还没安装开机服务，先执行：cd $DEST && ./launcher --install-service" >&2
    exit 1
  fi
fi
