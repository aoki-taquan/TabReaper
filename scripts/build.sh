#!/usr/bin/env bash
# TabReaper を読み込み可能な zip にパッケージする。
# 出力: dist/TabReaper-v<version>.zip
set -euo pipefail

cd "$(dirname "$0")/.."

VERSION="$(node -p "require('./manifest.json').version")"
NAME="TabReaper"
OUT="dist"
ZIP="${OUT}/${NAME}-v${VERSION}.zip"

# 拡張本体に必要なファイルだけを同梱(.git や CI 設定、ビルド成果物は除外)
FILES=(
  manifest.json
  background.js
  options.html
  options.js
  icons
  README.md
)

rm -rf "$OUT"
mkdir -p "$OUT"

# 既存 zip があれば消してから作る。-X でタイムスタンプ等の余計なメタを除く。
rm -f "$ZIP"
zip -r -X "$ZIP" "${FILES[@]}" -x '*.DS_Store' >/dev/null

echo "built: $ZIP"
