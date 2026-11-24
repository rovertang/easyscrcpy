#!/usr/bin/env bash
# 源码方式前台启动（开发用）。绿色包请直接运行 launcher。
set -euo pipefail
cd "$(dirname "$0")"
exec node --no-warnings=ExperimentalWarning server.mjs "$@"
