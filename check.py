#!/usr/bin/env python3
"""提交前检查 index.html（.githooks/pre-commit 自动运行；也可手动 python3 check.py）。有问题就退出码 1。"""
import base64, hashlib, re, sys
from html import unescape
html = open('index.html', encoding='utf-8').read()
emu = open('read-emulator.js', encoding='utf-8').read().strip()
bad = []

# 0. 图表库必须是官方发布的原文件（cdnjs 公布的校验值），且页面里的与文件一致。之后的检查都不看这一段
CHART_SHA512 = 'CQBWl4fJHWbryGE+Pc7UAxWMUMNMWzWxF4SQo9CgkJIN1kx6djDQZjh3Y8SZ1d+6I+1zze6Z7kHXO7q3UyZAWw=='
lib = open('chart.umd.min.js', 'rb').read()
if base64.b64encode(hashlib.sha512(lib).digest()).decode() != CHART_SHA512:
    bad.append('chart.umd.min.js 与官方发布的 4.4.1 不一致')
c, d = html.index('<!-- CHART START -->'), html.index('<!-- CHART END -->')
if html[c:d].split('<script>', 1)[1].rsplit('</script>', 1)[0].strip() != lib.decode().strip():
    bad.append('页面里的图表库与 chart.umd.min.js 不一致：运行 build-inline.sh')
html = html[:c] + html[d:]

# 0b. 代码里出现的网站，要么在 CSP 允许名单里，要么确定只是给人点的链接
csp = re.search(r'Content-Security-Policy" content="([^"]+)"', html).group(1)
LINK_ONLY = {'app.morpho.org', 't.me', 'www.w3.org', 'mark300351-rgb.github.io'} | {
    re.match(r'https://([^/]+)', u).group(1) for u in re.findall(r"\btx: '(https://[^']+)'", html)}   # 区块浏览器，见 CHAINS 表
hosts = set(re.findall(r'https?://([a-zA-Z0-9.-]+)', html.replace(csp, '')))
bad += [f'网站 {h} 不在 CSP 允许名单里，页面会连不上（只是链接的话加进 check.py 的 LINK_ONLY）' for h in sorted(hosts - set(re.findall(r'https://([\w.-]+)', csp)) - LINK_ONLY)]
if re.search(r'<script[^>]+src=', html):
    bad.append('页面加载了外部脚本')

# 1. 页面里的取数代码必须与源文件一致
a, b = '// ═══ READ-EMULATOR START', '// ═══ READ-EMULATOR END'
i = html.index(a)
if html[i:html.index('\n', html.index(b))].strip() != emu:
    bad.append('index.html 的取数代码与 read-emulator.js 不一致：改动写进 read-emulator.js，再运行 build-inline.sh')

# 2. 页面读取的金库字段，取数代码或页面里必须有地方生成
code = re.sub(r'(?m)(^|\s)//.*$', '', html)
page = re.sub(r'(?m)(^|\s)//.*$', '', html[:i] + html[html.index('\n', html.index(b)):])   # 取数代码里的 vault 是接口原始数据，不算
used = set(re.findall(r'\bvault\??\.([A-Za-z_]\w*)', page))
made = set(re.findall(r'(?<![\w.?])([A-Za-z_]\w*)\s*:', code)) | set(re.findall(r'\bvault\.(\w+)\s*=(?!=)', code)) | set(re.findall(r'[{,]\s*(\w+)\s*(?=[,}])', emu))
JS = {'find', 'filter', 'map', 'length', 'toLowerCase'}
bad += [f'页面读取 vault.{f}，但没有任何地方生成它' for f in sorted(used - made - JS)]

# 3. 按钮调用的函数必须存在；固定 id 必须存在
funcs = set(re.findall(r'function\s+([\w$]+)\s*\(', html)) | set(re.findall(r'(?:const|let|var)\s+([\w$]+)\s*=', html))
calls = set(re.findall(r'\bon(?:click|change|input|submit)="\s*([\w$]+)\(', html))
bad += [f'按钮调用了不存在的函数 {f}()' for f in sorted(calls - funcs - {'if', 'event'})]
ids = set(re.findall(r'\bid="([\w-]+)"', html)) | set(re.findall(r"\.id\s*=\s*'([\w-]+)'", html))
bad += [f'代码查找的 id "{x}" 不存在' for x in sorted(set(re.findall(r"getElementById\('([\w-]+)'\)", html)) - ids)]

# 4. 三种语言的文案键必须一样，用到的键必须有定义
marks = [m.start() for m in re.finditer(r"(?m)^  '(?:zh-CN|zh-TW|en)': \{", html)][:3]   # 主语言表在最前面
if len(marks) != 3 or 'liqPopTitle' not in html[marks[2]:html.index('\n};', marks[2])]:
    bad.append('没找到 3 份语言表')
else:
    ends = marks[1:] + [html.index('\n};', marks[2])]
    tabs = []
    for s, e in zip(marks, ends):
        body = re.sub(r"'(?:\\.|[^'\\])*'|\"(?:\\.|[^\"\\])*\"|`(?:\\.|[^`\\])*`", "''", html[s:e])
        tabs.append(set(re.findall(r'(?:^|[,{\s])([A-Za-z_]\w*)\s*:', body)) - {'en'})
    for n, x in zip(('简体', '繁体', '英文'), tabs):
        bad += [f'{n}缺少文案 {k}' for k in sorted(set.union(*tabs) - x)]
    # 占位符 {n} 三种语言要一致；HTML 里的初始文字要与简体文案一致
    LIT = r"'(?:\\.|[^'\\])*'|\"(?:\\.|[^\"\\])*\"|`(?:\\.|[^`\\])*`"
    text = [{k: re.sub(r'\\(.)', r'\1', v[1:-1]) for k, v in re.findall(rf'(?<!\w)(\w+):\s*({LIT})', html[s:e])} for s, e in zip(marks, ends)]
    holes = lambda v: set(re.findall(r'\{(\w+)', v))
    bad += [f'文案 {k} 的占位符三种语言不一致' for k in text[0] if len({frozenset(holes(x.get(k, ''))) for x in text}) > 1]
    for tag, rest in re.findall(r'(<[a-z][^>]*data-i18n="\w+"[^>]*>)([^<]*)', html[html.index('<body'):html.index('<script', html.index('<body'))]):
        k, attr = re.search(r'data-i18n="(\w+)"', tag).group(1), re.search(r'data-i18n-attr="([\w-]+)"', tag)
        shown = re.search(rf'\s{attr.group(1)}="([^"]*)"', tag).group(1) if attr else rest
        if unescape(shown) != text[0].get(k): bad.append(f'HTML 里 {k} 的初始文字与简体文案不一致')
    want = set(re.findall(r"(?<![\w.$])t\('(\w+)'", html)) | set(re.findall(r'data-i18n="(\w+)"', html))
    bad += [f'用到的文案 {k} 没有定义' for k in sorted(want - tabs[0])]

print('\n'.join('✗ ' + x for x in bad) if bad else '✓ 页面检查通过')
sys.exit(bool(bad))
