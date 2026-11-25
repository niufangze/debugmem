"""
合成故障生成器：写一批**真实会崩**的 Python 程序，抓真实 traceback，再写修复版并验证修复有效。

⚠️ 诚信红线（务必遵守，违反则整个评估作废）
  这批数据是我自己造的 bug + 我自己写的修复，**不能**用于：
    - "第 5 次干预次数下降"（我自己修自己，不是人）
    - 复用率 / 激活精确率等**效果类**指标（我会天然让答案对得上）
  它可以合法用于：
    - 流水线压力测试（解析 / 去重 / 聚类 / 检索在小语料上是否还成立）
    - M3 归纳器的**管道**开发（prompt 结构、JSON 校验、溯源检查、退审核）
  因此下游必须写进**独立数据库**，并打 source='synthetic-fault-injection'。
  scripts/synthetic-ingest.js 会强制这一点，且拒绝写入 globalStorage 里的真实库。

做法说明
  用 compile()+exec 在进程内执行，而不是起子进程：
  本环境禁止子进程管道，且进程内执行更快（60 个程序 ~1 秒）。
  traceback 里会带一层 harness 帧，落库前会剥掉（只保留用户代码帧）。
"""
import contextlib
import io
import json
import os
import traceback

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "synthetic_faults.json")
WORKDIR = os.path.join("synthetic")   # 落库时用的相对路径前缀（不写真实绝对路径）

# 变体：换变量名/数值，让"同根因不同写法"能被去重与聚类的真实行为暴露出来
VARIANTS = [
    {"a": "user", "n": "5", "attr": "name", "missing": "age", "missing_mod": "totally_missing_pkg_a", "missing_file": "no_such_a.txt"},
    {"a": "record", "n": "9", "attr": "title", "missing": "score", "missing_mod": "totally_missing_pkg_b", "missing_file": "no_such_b.txt"},
    {"a": "item", "n": "12", "attr": "value", "missing": "level", "missing_mod": "totally_missing_pkg_c", "missing_file": "no_such_c.txt"},
]

# (id, 期望异常, 出错模板, 修复模板)
# 期望异常写死是为了**验证故障真的复现了**——没抛出预期异常就报错，不许静默通过
TEMPLATES = [
    ("null-attr", "AttributeError",
     "{a} = None\nprint({a}.{attr})\n",
     "{a} = None\nprint(None if {a} is None else {a}.{attr})\n"),
    ("none-append", "AttributeError",
     "{a} = None\n{a}.append(1)\n",
     "{a} = None\nif {a} is not None:\n    {a}.append(1)\n"),
    ("none-subscript", "TypeError",
     "{a} = None\nprint({a}[0])\n",
     "{a} = None\nprint(None if {a} is None else {a}[0])\n"),
    ("none-add", "TypeError",
     "{a} = None\nprint({a} + 1)\n",
     "{a} = None\nprint(({a} or 0) + 1)\n"),
    ("none-len", "TypeError",
     "{a} = None\nprint(len({a}))\n",
     "{a} = None\nprint(0 if {a} is None else len({a}))\n"),
    ("none-compare", "TypeError",
     "{a} = None\nprint({a} < 3)\n",
     "{a} = None\nprint({a} is not None and {a} < 3)\n"),
    ("none-concat", "TypeError",
     "{a} = None\nprint('x' + {a})\n",
     "{a} = None\nprint('x' + str({a}))\n"),
    ("name-typo", "NameError",
     "print({a}_totl)\n",
     "{a}_totl = 0\nprint({a}_totl)\n"),
    ("unbound-local", "UnboundLocalError",
     "def f():\n    print({a})\n    {a} = 1\nf()\n",
     "def f():\n    {a} = 1\n    print({a})\nf()\n"),
    ("key-missing", "KeyError",
     "d = {{'k': 1}}\nprint(d['{missing}'])\n",
     "d = {{'k': 1}}\nprint(d.get('{missing}'))\n"),
    ("index-oob", "IndexError",
     "rows = [1, 2]\nprint(rows[{n}])\n",
     "rows = [1, 2]\nprint(rows[{n}] if {n} < len(rows) else None)\n"),
    ("format-placeholder", "IndexError",
     "'{{0}} {{2}}'.format(1, 2)\n",
     "'{{0}} {{1}}'.format(1, 2)\n"),
    ("type-add", "TypeError",
     "print(1 + 'x{a}')\n",
     "print(str(1) + 'x{a}')\n"),
    ("type-argcount", "TypeError",
     "def f(a, b):\n    return a\nf({n})\n",
     "def f(a, b=0):\n    return a\nf({n})\n"),
    ("import-missing", "ModuleNotFoundError",
     "import {missing_mod}\n",
     "import importlib.util\nassert importlib.util.find_spec('json') is not None\n"),
    ("file-missing", "FileNotFoundError",
     "open('{missing_file}')\n",
     "import os\nassert not os.path.exists('{missing_file}')\n"),
    ("syntax-colon", "SyntaxError",
     "if True\n    print(1)\n",
     "if True:\n    print(1)\n"),
    ("indent-block", "IndentationError",
     "def f():\nreturn 1\n",
     "def f():\n    return 1\n"),
    ("recursion-depth", "RecursionError",
     "def f(n):\n    return f(n + 1)\nf(0)\n",
     "def f(n):\n    return 0 if n > 3 else f(n + 1)\nf(0)\n"),
    ("assert-fail", "AssertionError",
     "assert 1 == {n}, 'values must match'\n",
     "assert 1 == 1\n"),
    ("zero-div", "ZeroDivisionError",
     "print(1 / 0)\n",
     "print(1 / 1)\n"),
    ("attr-typo", "AttributeError",
     "x = 1\nx.{attr}\n",
     "x = 1\nprint(x.real)\n"),
    ("module-attr", "AttributeError",
     "import math\nmath.{attr}()\n",
     "import math\nmath.sqrt(4)\n"),
    ("int-parse", "ValueError",
     "int('ab{n}')\n",
     "int('1')\n"),
    ("unpack-mismatch", "ValueError",
     "a, b = [1, 2, {n}]\n",
     "a, b = [1, 2][:2]\n"),
    ("not-callable", "TypeError",
     "x = {n}\nx()\n",
     "x = {n}\nprint(x)\n"),
    ("not-iterable", "TypeError",
     "for i in {n}:\n    pass\n",
     "for i in range({n}):\n    pass\n"),
]

HARNESS_MARK = "gen_synthetic_faults.py"


def format_traceback_clean(exc, abs_path, rel_path):
    """
    重建 traceback：**按帧过滤**而不是按行过滤。

    早期版本按行删"含 harness 文件名的行"，结果只删掉了 `File "..."` 那行，
    它下面的源码行 `    exec(code, g)` 留在原地，落库的原文就带了一条幽灵帧。
    正确做法是过滤 tb 帧后重新格式化。
    """
    frames = traceback.extract_tb(exc.__traceback__)
    kept = []
    for f in frames:
        if HARNESS_MARK in (f.filename or ""):
            continue
        # 绝对路径换成相对路径，避免把本机用户名写进数据
        fn = (f.filename or "").replace(abs_path, rel_path)
        # 3.11+ 的 FrameSummary 是 slots 类，没有 _replace，必须显式构造
        kept.append(
            traceback.FrameSummary(
                fn,
                f.lineno,
                f.name,
                lookup_line=False,
                line=f.line,
                end_lineno=getattr(f, "end_lineno", None),
                colno=getattr(f, "colno", None),
                end_colno=getattr(f, "end_colno", None),
            )
        )
    head = "Traceback (most recent call last):\n" if kept else ""
    body = "".join(traceback.StackSummary.from_list(kept).format())
    tail = "".join(traceback.format_exception_only(type(exc), exc))
    # SyntaxError 的绝对路径不在帧里（它没有 traceback 帧），只能对整段做替换，
    # 否则会把这台机器的用户名写进语料。
    tail = tail.replace(abs_path, rel_path).replace(os.path.abspath(abs_path), rel_path)
    body = body.replace(abs_path, rel_path)
    return head + body + tail


def run_source(src, filename):
    """返回 (异常对象或 None)。

    注意：被测程序自己会 print，必须把它们重定向掉，
    否则生成器的输出会被几十行 "None"/"1"/"False" 淹没（踩过）。
    """
    try:
        code = compile(src, filename, "exec")
        g = {"__name__": "__main__", "__file__": filename}
        with contextlib.redirect_stdout(io.StringIO()):
            exec(code, g)
        return None
    except BaseException as e:
        return e


def main():
    records = []
    problems = []
    buggy_dir = os.path.join(os.path.dirname(OUT), WORKDIR)
    os.makedirs(buggy_dir, exist_ok=True)

    for tmpl_id, expect, buggy_tpl, fixed_tpl in TEMPLATES:
        for vi, var in enumerate(VARIANTS, start=1):
            case_id = f"{tmpl_id}-v{vi}"
            rel = f"{WORKDIR}/{case_id}.py"
            abs_path = os.path.join(os.path.dirname(OUT), rel)
            buggy = buggy_tpl.format(**var)
            fixed = fixed_tpl.format(**var)
            with open(abs_path, "w", encoding="utf-8") as fh:
                fh.write(buggy)

            raised = run_source(buggy, abs_path)
            if raised is None:
                problems.append(f"{case_id}: 期望崩溃但没有（故障没复现）")
                continue
            exc_type = type(raised).__name__
            if exc_type != expect:
                problems.append(f"{case_id}: 期望 {expect} 实际 {exc_type}")
                continue

            # 验证修复真的有效——否则"修复数据"是假的
            if run_source(fixed, abs_path) is not None:
                problems.append(f"{case_id}: 修复版仍崩溃")
                continue

            records.append({
                "id": case_id,
                "template": tmpl_id,
                "expectException": exc_type,
                "file": rel,
                "buggySource": buggy,
                "fixedSource": fixed,
                "stderr": format_traceback_clean(raised, abs_path, rel),
            })

    with open(OUT, "w", encoding="utf-8") as fh:
        json.dump(
            {
                "note": "合成故障注入数据。禁止用于效果类指标（干预次数/复用率/精确率）。",
                "producer": "gen_synthetic_faults.py",
                "tag": "synthetic-fault-injection",
                "cases": records,
            },
            fh,
            ensure_ascii=False,
            indent=2,
        )

    print(f"模板 {len(TEMPLATES)} × 变体 {len(VARIANTS)} = {len(TEMPLATES)*len(VARIANTS)} 个程序")
    print(f"有效记录 {len(records)} 条" + (f"，问题 {len(problems)} 条" if problems else "，零问题"))
    for p in problems:
        print("  ✘ " + p)
    print(f"输出: {OUT}")


if __name__ == "__main__":
    main()
