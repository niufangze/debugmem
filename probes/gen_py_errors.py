"""
生成真实 Python 报错语料库。

为什么不用假数据：Python 的 traceback 格式高度结构化，但边界情况多
（SyntaxError 没有 Traceback 头、有 caret 行、有 chained exception、
异常消息里带引号和类型名）。只有真跑一遍才知道解析器哪里会崩。

做法：对每个 case 用 compile(filename=...) + exec 在**进程内**执行，
捕获 traceback.format_exc()。这样既避免子进程管道（本环境不允许），
又能让 traceback 里出现真实的文件名与行号。
"""
import json
import os
import traceback

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "py_errors.json")

CASES = [
    # —— 名字/作用域 ——
    ("NameError-typo", "print(total_price)\n", "NameError"),
    ("NameError-builtin-typo", "lenght = 3\nprint(len([1,2]))\nprint(lenght)\n", "NameError"),
    ("UnboundLocalError", "def f():\n    print(x)\n    x = 1\nf()\n", "UnboundLocalError"),
    # —— 类型 ——
    ("TypeError-operand", "a = 1 + 'x'\n", "TypeError"),
    # —— None 参与运算：这三类按根因族边界属于"空值"，不属于"类型不匹配" ——
    # 加进语料是为了覆盖 identity 层的 null-deref 口径缺口（评审 R3）。
    ("NoneType-add", "x = None\ny = x + 1\n", "TypeError"),
    ("NoneType-len", "x = None\nlen(x)\n", "TypeError"),
    ("NoneType-compare", "x = None\nprint(x < 3)\n", "TypeError"),
    ("NoneType-concat", "name = 'a' + None\n", "TypeError"),
    ("TypeError-concat", "name = 'a' + 2\n", "TypeError"),
    ("TypeError-not-callable", "x = 5\nx()\n", "TypeError"),
    ("TypeError-not-iterable", "for i in 7:\n    pass\n", "TypeError"),
    ("TypeError-argcount", "def f(a, b):\n    return a\nf(1)\n", "TypeError"),
    # 命名注意：这条抛的是 IndexError（format 占位符越界），不是 TypeError。
    # 早期误命名为 TypeError-format，评审指出会误导阅读，已改正。
    ("IndexError-format-empty", "'{}'.format()\n", "IndexError"),
    # —— 空值/属性 ——
    ("AttributeError-NoneType", "user = None\nprint(user.name)\n", "AttributeError"),
    ("AttributeError-NoneType-call", "data = None\ndata.append(1)\n", "AttributeError"),
    ("AttributeError-missing", "x = 1\nx.foo\n", "AttributeError"),
    ("AttributeError-module", "import math\nmath.nope()\n", "AttributeError"),
    ("NoneType-not-subscriptable", "v = None\nprint(v[0])\n", "TypeError"),
    # —— 容器 ——
    ("KeyError", "d = {'a': 1}\nprint(d['b'])\n", "KeyError"),
    ("IndexError-list", "rows = [1, 2]\nprint(rows[5])\n", "IndexError"),
    ("IndexError-format", "'{0} {2}'.format(1, 2)\n", "IndexError"),
    ("ValueError-unpack", "a, b = [1, 2, 3]\n", "ValueError"),
    ("ValueError-int", "n = int('abc')\n", "ValueError"),
    ("ZeroDivisionError", "r = 10 / 0\n", "ZeroDivisionError"),
    ("ZeroDivisionError-mod", "r = 10 % 0\n", "ZeroDivisionError"),
    # —— 导入/文件 ——
    ("ModuleNotFoundError", "import totally_missing_pkg_xyz\n", "ModuleNotFoundError"),
    ("ModuleNotFoundError-from", "from os.path import not_a_real_name\n", "ImportError"),
    ("FileNotFoundError", "f = open('no_such_file_xyz.txt')\n", "FileNotFoundError"),
    # —— 语法/缩进 ——
    ("SyntaxError", "def f(\n    return 1\n", "SyntaxError"),
    ("SyntaxError-colon", "if True\n    print(1)\n", "SyntaxError"),
    ("IndentationError", "def f():\nreturn 1\n", "IndentationError"),
    ("TabError", "if True:\n\tx = 1\n        y = 2\n", "TabError"),
    # —— 运行时资源 ——
    ("RecursionError", "def f(n):\n    return f(n + 1)\nf(0)\n", "RecursionError"),
    ("AssertionError", "assert 1 == 2, 'values must match'\n", "AssertionError"),
    # —— 嵌套调用（多帧）——
    ("MultiFrame-KeyError", "def load():\n    return {}\ndef get(d):\n    return d['user']\ndef main():\n    return get(load())\nmain()\n", "KeyError"),
    ("MultiFrame-NoneAttr", "class Svc:\n    def get(self):\n        return None\ndef render(u):\n    return u.name\nrender(Svc().get())\n", "AttributeError"),
    # —— 链式异常（raise from）——
    ("Chained-exception", "try:\n    int('x')\nexcept ValueError as e:\n    raise RuntimeError('convert failed') from e\n", "RuntimeError"),
]


def run_case(name, src, expect):
    # 相对路径：产物 py_errors.json 可能被贴进文档，不该带本机绝对路径
    filename = os.path.join("app_demo", name + ".py")
    rec = {"name": name, "expect": expect, "stdout": "", "stderr": "", "ok": False}
    try:
        code = compile(src, filename, "exec")
        g = {"__name__": "__main__", "__file__": filename}
        exec(code, g)
        rec["ok"] = True  # 没抛异常
        return rec
    except BaseException:
        rec["stderr"] = traceback.format_exc()
        return rec


def main():
    records = [run_case(n, s, e) for n, s, e in CASES]
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(records, f, ensure_ascii=False, indent=2)
    raised = sum(1 for r in records if r["stderr"])
    print(f"生成 {len(records)} 个 case，其中 {raised} 个产生了 traceback 文本")
    print(f"输出: {OUT}")
    # 打印第一条样例，确认格式真实
    sample = next(r for r in records if r["stderr"])
    print("\n--- 样例 traceback ---")
    print(sample["stderr"])


if __name__ == "__main__":
    main()
