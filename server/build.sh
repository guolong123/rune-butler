#!/bin/bash
# 生成 server 插件部署副本（自包含，可直接放到 ~/.config/opencode/plugins/rune-butler/）
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/server/dist"
mkdir -p "$OUT"
cp "$ROOT/server/server.js" "$OUT/server.js"
cp "$ROOT/model.js" "$OUT/model.cjs"
sed 's|require("./model")|require("./model.cjs")|' "$ROOT/tools.js" > "$OUT/tools.cjs"
printf '{"type":"module"}\n' > "$OUT/package.json"
echo "built $OUT"
