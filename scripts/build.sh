#!/usr/bin/env bash
# TabReaper を読み込み可能な zip にパッケージする。
# 出力: dist/TabReaper-v<version>.zip(解凍すると TabReaper/ フォルダができる)
set -euo pipefail

cd "$(dirname "$0")/.."

VERSION="$(node -p "require('./manifest.json').version")"
NAME="TabReaper"
OUT="dist"
STAGE="${OUT}/${NAME}"
ZIP_BASENAME="${NAME}-v${VERSION}.zip"
ZIP="${OUT}/${ZIP_BASENAME}"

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
mkdir -p "$STAGE"

# 解凍時に TabReaper/ フォルダができるよう、一段かませてからその中身をコピー
for f in "${FILES[@]}"; do
  cp -R "$f" "$STAGE/"
done

# dist 内で TabReaper フォルダごと zip 化。-X で余計なメタを除く。
(
  cd "$OUT"
  rm -f "$ZIP_BASENAME"
  zip -r -X "$ZIP_BASENAME" "$NAME" -x '*.DS_Store' >/dev/null
)

# zip だけ残してステージングは掃除
rm -rf "$STAGE"

echo "built: $ZIP"
