#!/usr/bin/env python3
"""提交前检查 index.html（.githooks/pre-commit 自动运行；也可手动 python3 check.py）。有问题就退出码 1。"""
import re, sys
html = open('index.html', encoding='utf-8').read()
emu = open('read-emulator.js', encoding='utf-8').read().strip()
bad = []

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
OPTIONAL = {'recs-container'}   # 推荐区已从页面移除，代码见到没有就直接返回
bad += [f'代码查找的 id "{x}" 不存在' for x in sorted(set(re.findall(r"getElementById\('([\w-]+)'\)", html)) - ids - OPTIONAL)]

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
    want = set(re.findall(r"(?<![\w.$])t\('(\w+)'", html)) | set(re.findall(r'data-i18n="(\w+)"', html))
    bad += [f'用到的文案 {k} 没有定义' for k in sorted(want - tabs[0])]

print('\n'.join('✗ ' + x for x in bad) if bad else '✓ 页面检查通过')
sys.exit(bool(bad))
