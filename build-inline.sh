#!/usr/bin/env bash
# 把 read-emulator.js 同步进 index.html 的 READ-EMULATOR START/END 区间（单文件 PWA，页面不加载外部 js）
# 如果有人直接改了 index.html 里的这一段，同步会把改动冲掉（3.2.0 因此丢过流动性弹窗的数据），所以先比对，不一致就停下
set -euo pipefail
cd "$(dirname "$0")"
python3 - <<'PY'
import subprocess, sys
html = open('index.html', encoding='utf-8').read()
emu = open('read-emulator.js', encoding='utf-8').read().strip() + '\n'
start, end = '// ═══ READ-EMULATOR START', '// ═══ READ-EMULATOR END'
i = html.index(start); j = html.index('\n', html.index(end)) + 1
last = subprocess.run(['git', 'show', 'HEAD:read-emulator.js'], capture_output=True, text=True, check=True).stdout.strip() + '\n'
if html[i:j] not in (emu, last):
    sys.exit('已停止：index.html 的取数代码里有 read-emulator.js 没有的改动，同步会把它冲掉。\n先把改动写进 read-emulator.js，再运行本脚本。')
open('index.html', 'w', encoding='utf-8').write(html[:i] + emu + html[j:])
PY
echo "synced read-emulator.js → index.html"
