#!/usr/bin/env bash
# 把 read-emulator.js 同步进 index.html 的 READ-EMULATOR START/END 区间（单文件 PWA，页面不加载外部 js）
set -euo pipefail
cd "$(dirname "$0")"
python3 - <<'PY'
import re
html = open('index.html', encoding='utf-8').read()
emu = open('read-emulator.js', encoding='utf-8').read().strip() + '\n'
start, end = '// ═══ READ-EMULATOR START', '// ═══ READ-EMULATOR END'
if start in html:
    i = html.index(start); j = html.index('\n', html.index(end)) + 1
    html = html[:i] + emu + html[j:]
else:
    anchor = 'async function gql(query, variables = {}) {'
    assert html.count(anchor) == 1
    html = html.replace(anchor, emu + '\n' + anchor + "\n  if (MM_DATA_SOURCE === 'read') return readGql(query, variables);   // 新数据源：Read API")
open('index.html', 'w', encoding='utf-8').write(html)
PY
echo "synced read-emulator.js → index.html"
