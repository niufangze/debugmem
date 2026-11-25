"""重新生成 corpus/verify/cases 与 corpus/verify/fixed 的 20 条对照用例。

为什么要有这个脚本而不是直接放 40 个文件：
  1. 两份文件的头部注释必须**逐字相同**，否则捕获到的 fix_diff 里会混进注释差异，
     看起来像"改了 4 行"其实只改了 1 行（上一版就是这个问题，已修）；
  2. 生成完就地自检（buggy 必须抛指定异常、fixed 必须干净退出），
     避免出现"某个 case 其实不崩"这种静默失真的语料。

为什么用 compile+exec 而不是 subprocess：
  本机沙箱不允许子进程管道，subprocess 捕获输出会 EPERM。compile(filename=...) 照样能得到
  真实的文件名与行号，验证目的完全达到。

用法：
  python corpus/verify/make_cases.py          # 生成 + 自检
  python corpus/verify/make_cases.py --check  # 只自检，不写文件
"""

import os
import sys

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

HERE = os.path.dirname(os.path.abspath(__file__))
CASES = os.path.join(HERE, "cases")
FIXED = os.path.join(HERE, "fixed")

# (编号, 期望异常, 根因族, 现象, 改法, 有 bug 的代码, 修好后的代码)
SPECS = [
    (
        1, "AttributeError", "null-deref",
        "对可能为 None 的返回值直接取属性",
        "访问前判空，给一个空字符串兜底",
        "def get_user():\n    return None\n\n\nuser = get_user()\nprint(user.name)\n",
        'def get_user():\n    return None\n\n\nuser = get_user()\nprint(user.name if user is not None else "(空)")\n',
    ),
    (
        2, "AttributeError", "null-deref",
        "查询结果为空时仍然调用 .strip()",
        "兼容 None 返回：(find_name() or \"\").strip()",
        "def find_name():\n    return None\n\n\nprint(find_name().strip())\n",
        'def find_name():\n    return None\n\n\nprint((find_name() or "").strip())\n',
    ),
    (
        3, "AttributeError", "null-deref",
        "容器初值是 None，却直接 append",
        "先判空再 append，或把初值改成 []",
        "items = None\nitems.append(1)\nprint(items)\n",
        "items = None\nif items is None:\n    items = []\nitems.append(1)\nprint(items)\n",
    ),
    (
        4, "TypeError", "null-deref",
        "None 参与算术运算（空值不是类型错）",
        "用 (count or 0) 兜底后再运算",
        "count = None\ntotal = count + 1\nprint(total)\n",
        "count = None\ntotal = (count or 0) + 1\nprint(total)\n",
    ),
    (
        5, "TypeError", "type-mismatch",
        "int 与 str 直接相加",
        "显式转换：str(1) + \"a\"",
        'print(1 + "a")\n',
        'print(str(1) + "a")\n',
    ),
    (
        6, "TypeError", "type-mismatch",
        "拼接时把 int 当 str 用",
        "在边界处转换一次：\"年龄: \" + str(age)",
        'age = 18\nprint("年龄: " + age)\n',
        'age = 18\nprint("年龄: " + str(age))\n',
    ),
    (
        7, "TypeError", "type-mismatch",
        "len() 收到了没有长度概念的对象",
        "len 只接受可求长度的对象",
        "print(len(5))\n",
        'print(len("5"))\n',
    ),
    (
        8, "AttributeError", "missing-attr",
        "对象存在，但没有这个属性",
        "改成确实存在的属性",
        "x = 1\nprint(x.foo)\n",
        "x = 1\nprint(x.real)\n",
    ),
    (
        9, "KeyError", "missing-key",
        "字典取一个不存在的键",
        "用 d.get(\"b\") 而不是 d[\"b\"]",
        'd = {"a": 1}\nprint(d["b"])\n',
        'd = {"a": 1}\nprint(d.get("b"))\n',
    ),
    (
        10, "KeyError", "missing-key",
        "配置项缺失时直接下标访问",
        "给默认值：config.get(\"port\", 8080)",
        'config = {"host": "localhost"}\nprint(config["port"])\n',
        'config = {"host": "localhost"}\nprint(config.get("port", 8080))\n',
    ),
    (
        11, "KeyError", "missing-key",
        "计数器的键还没初始化就 += 1",
        "counts[\"y\"] = counts.get(\"y\", 0) + 1",
        'counts = {"x": 1}\ncounts["y"] += 1\nprint(counts)\n',
        'counts = {"x": 1}\ncounts["y"] = counts.get("y", 0) + 1\nprint(counts)\n',
    ),
    (
        12, "IndexError", "index-oob",
        "列表下标越界",
        "取之前先查长度",
        "rows = [1, 2]\nprint(rows[5])\n",
        "rows = [1, 2]\nprint(rows[5] if len(rows) > 5 else None)\n",
    ),
    (
        13, "IndexError", "type-mismatch",
        "format 占位符比实参多（不是列表越界）",
        "占位符与实参数量对齐",
        'print("{} {}".format("a"))\n',
        'print("{} {}".format("a", ""))\n',
    ),
    (
        14, "IndexError", "index-oob",
        "空列表取第 0 个",
        "取之前判空：items[0] if items else None",
        "items = []\nprint(items[0])\n",
        "items = []\nprint(items[0] if items else None)\n",
    ),
    (
        15, "NameError", "undefined-name",
        "变量名拼错/未定义就使用",
        "先定义再使用",
        "total_price = 100\nprint(totl_price)\n",
        "total_price = 100\nprint(total_price)\n",
    ),
    (
        16, "UnboundLocalError", "undefined-name",
        "函数内赋值在后，使用在前",
        "把赋值提到使用之前",
        "def f():\n    print(x)\n    x = 1\n\n\nf()\n",
        "def f():\n    x = 1\n    print(x)\n\n\nf()\n",
    ),
    (
        17, "ModuleNotFoundError", "import-missing",
        "导入了一个不存在的包",
        "换成实际存在的模块（真实场景是装包/改导入路径）",
        "import totally_missing_pkg_xyz\nprint(totally_missing_pkg_xyz)\n",
        "import json\nprint(json.dumps({\"ok\": True}))\n",
    ),
    (
        18, "ImportError", "import-missing",
        "从模块里导入了一个不存在的名字",
        "换成确实存在的名字",
        "from os.path import not_a_real_name\nprint(not_a_real_name)\n",
        "from json import dumps\nprint(dumps({\"ok\": True}))\n",
    ),
    (
        19, "SyntaxError", "syntax",
        "if 后面漏了冒号",
        "补上冒号",
        "if True\n    print(1)\n",
        "if True:\n    print(1)\n",
    ),
    (
        20, "IndentationError", "syntax",
        "函数体没有缩进",
        "给函数体缩进",
        "def f():\nreturn 1\n",
        "def f():\n    return 1\n\n\nprint(f())\n",
    ),
]


def header(num, expect, family, symptom, fix):
    # 两份文件共用同一份头部：fix_diff 里就不会混进注释改动
    return (
        f"# case{num:02d} | 期望异常: {expect} | 根因族: {family}\n"
        f"# 现象: {symptom}\n"
        f"# 改法: {fix}\n"
        "\n"
    )


def run_source(name, src):
    """在进程内跑源码，返回 (ok, exception_name)。不用子进程：沙箱禁止管道。"""
    try:
        code = compile(src, name, "exec")
    except SyntaxError as e:
        return False, type(e).__name__
    # 屏蔽 fixed 版本的 print 输出：自检表只看结论，不要被 40 行 stdout 冲掉
    import io
    from contextlib import redirect_stdout

    buf = io.StringIO()
    try:
        with redirect_stdout(buf):
            exec(code, {"__name__": "__main__"})
    except BaseException as e:  # noqa: BLE001 —— 故意连 KeyboardInterrupt 都不放过
        return False, type(e).__name__
    return True, ""


def check_only():
    bad = 0
    print(f"{'case':<6} {'期望':<20} {'实际(buggy)':<20} {'fixed 干净退出':<14} 结论")
    for num, expect, family, _s, _f, buggy, fixed in SPECS:
        name = f"case{num:02d}.py"
        ok_b, got = run_source(name, header(num, expect, family, _s, _f) + buggy)
        ok_f, got_f = run_source(name, header(num, expect, family, _s, _f) + fixed)
        type_ok = (not ok_b) and got == expect
        fixed_ok = ok_f
        verdict = "OK" if (type_ok and fixed_ok) else "FAIL"
        if verdict == "FAIL":
            bad += 1
        print(f"{name:<6} {expect:<20} {got or '(未抛异常)':<20} {('是' if fixed_ok else '否:' + got_f):<14} {verdict}")
    return bad


def write_all():
    os.makedirs(CASES, exist_ok=True)
    os.makedirs(FIXED, exist_ok=True)
    for num, expect, family, symptom, fix, buggy, fixed in SPECS:
        h = header(num, expect, family, symptom, fix)
        with open(os.path.join(CASES, f"case{num:02d}.py"), "w", encoding="utf-8", newline="\n") as f:
            f.write(h + buggy)
        with open(os.path.join(FIXED, f"case{num:02d}.py"), "w", encoding="utf-8", newline="\n") as f:
            f.write(h + fixed)
    print(f"已写入 {len(SPECS)} 组文件到 cases/ 与 fixed/")


def main():
    if "--check" not in sys.argv:
        write_all()
    bad = check_only()
    if bad:
        print(f"\n{bad} 条不自洽，先修语料再拿去验证。")
        return 1
    print(f"\n20/20 自洽：buggy 抛对的异常，fixed 干净退出。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
