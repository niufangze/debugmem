"""生成 L1 语料：14 个真实的 Python 缺陷 + 它们修好后的版本。

为什么要有这个目录（以及它不能干什么）：

  ✅ 能做的：让扩展在真实终端里记录 14 条 L1 轨迹（真实崩溃、真实 diff），
     用来验证「采集 → 去重 → 归纳 → 结晶」整条管道在有一定数据量时是否成立。
  ❌ 不能做的：证明插件"帮到了人"。bug 是我写的、修复也是我写的，
     用这种数据算复用率/干预次数，就是自欺。
     所以它必须放在**独立工作区**（记忆按工作区隔离），绝不进你的真实项目库。

一个文件一个缺陷，是为了让"跑崩 → 改 → 重跑"的对应关系干净：
扩展用 `命令行|签名` 匹配同一次回归，同一文件两次跑的命令行必须完全一致。

用法：
  python corpus/l1/make_corpus.py          # 生成 buggy/ 与 fixed/ + 自检 + 导出真实 traceback
  python corpus/l1/make_corpus.py --check  # 只自检，不写文件
"""

import json
import os
import sys
import traceback

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

HERE = os.path.dirname(os.path.abspath(__file__))
BUGGY = os.path.join(HERE, "buggy")
FIXED = os.path.join(HERE, "fixed")
TRACEBACKS = os.path.join(HERE, "tracebacks.json")

# (文件名, 期望异常, 根因族, 现象, 改法, 有 bug 的代码, 修好后的代码)
SPECS = [
    (
        "report_top_ips.py", "AttributeError", "null-deref",
        "日志里有一条 ip 缺失（None），直接 split 就炸",
        "取值后先判空，跳过坏行",
        '''"""统计访问日志里每个网段出现了多少次。"""

LOGS = [
    {"ip": "10.0.0.1", "status": 200},
    {"ip": None, "status": 500},
    {"ip": "10.0.0.2", "status": 200},
    {"ip": "10.0.0.1", "status": 404},
]


def top_subnets(logs):
    counts = {}
    for row in logs:
        ip = row.get("ip")
        subnet = ip.split(".")[0]
        counts[subnet] = counts.get(subnet, 0) + 1
    return counts


if __name__ == "__main__":
    print(top_subnets(LOGS))
''',
        '''"""统计访问日志里每个网段出现了多少次。"""

LOGS = [
    {"ip": "10.0.0.1", "status": 200},
    {"ip": None, "status": 500},
    {"ip": "10.0.0.2", "status": 200},
    {"ip": "10.0.0.1", "status": 404},
]


def top_subnets(logs):
    counts = {}
    for row in logs:
        ip = row.get("ip")
        if not ip:
            continue
        subnet = ip.split(".")[0]
        counts[subnet] = counts.get(subnet, 0) + 1
    return counts


if __name__ == "__main__":
    print(top_subnets(LOGS))
''',
    ),
    (
        "avg_latency.py", "TypeError", "null-deref",
        "采样里混了 None（失败的请求没有耗时），累加时炸",
        "求和时跳过 None，分母也要跟着减",
        '''"""算平均响应耗时。失败的请求耗时记作 None。"""

SAMPLES = [120, None, 340, 210]


def average(samples):
    total = 0
    used = 0
    for value in samples:
        total += value
        used += 1
    return total / used


if __name__ == "__main__":
    print(average(SAMPLES))
''',
        '''"""算平均响应耗时。失败的请求耗时记作 None。"""

SAMPLES = [120, None, 340, 210]


def average(samples):
    total = 0
    used = 0
    for value in samples:
        if value is None:
            continue
        total += value
        used += 1
    return total / used


if __name__ == "__main__":
    print(average(SAMPLES))
''',
    ),
    (
        "normalize_tags.py", "AttributeError", "null-deref",
        "标签列表里有个空位（None），统一清洗时炸",
        "先把 None 归一成空串再处理",
        '''"""把采集到的标签统一成小写、去空格。"""

RAW_TAGS = ["  api ", None, " web "]


def normalize(tags):
    return [t.strip().lower() for t in tags]


if __name__ == "__main__":
    print(normalize(RAW_TAGS))
''',
        '''"""把采集到的标签统一成小写、去空格。"""

RAW_TAGS = ["  api ", None, " web "]


def normalize(tags):
    return [(t or "").strip().lower() for t in tags]


if __name__ == "__main__":
    print(normalize(RAW_TAGS))
''',
    ),
    (
        "user_profile.py", "AttributeError", "missing-attr",
        "对象存在，但属性名拼错了",
        "改成实际存在的属性名",
        '''"""打印一个用户的小档案。"""


class User:
    def __init__(self, name, email):
        self.name = name
        self.email = email


if __name__ == "__main__":
    u = User("ada", "ada@example.com")
    print(u.nmae)
''',
        '''"""打印一个用户的小档案。"""


class User:
    def __init__(self, name, email):
        self.name = name
        self.email = email


if __name__ == "__main__":
    u = User("ada", "ada@example.com")
    print(u.name)
''',
    ),
    (
        "parse_config.py", "KeyError", "missing-key",
        "可选配置项缺失，直接下标访问",
        "改用 get 并给默认值",
        # 注意：这个缺陷刻意写在**函数里**而不是模块顶层。
        # 去重键是「异常类型|出错函数|路径桶|消息模板」，两条同类型、同函数、同目录、
        # 同模板的报错会被合并成一条（真实数据里 13 次报错就只沉淀了 9 条）。
        # 语料要保证每个族真的能到 3 条，就得让它们的位置语义不同。
        '''"""读取数据库配置，输出超时时间。"""

CONFIG = {"host": "localhost", "port": 5432}


def load_timeout(cfg):
    return cfg["timeout"]


if __name__ == "__main__":
    print("timeout =", load_timeout(CONFIG))
''',
        '''"""读取数据库配置，输出超时时间。"""

CONFIG = {"host": "localhost", "port": 5432}


def load_timeout(cfg):
    return cfg.get("timeout", 30)


if __name__ == "__main__":
    print("timeout =", load_timeout(CONFIG))
''',
    ),
    (
        "count_status.py", "KeyError", "missing-key",
        "计数器的键还没初始化就 += 1",
        "用 get 取当前值再自增",
        '''"""统计各个 HTTP 状态码出现的次数。"""

STATUSES = ["200", "404", "200", "500", "404"]

if __name__ == "__main__":
    counts = {}
    for code in STATUSES:
        counts[code] += 1
    print(counts)
''',
        '''"""统计各个 HTTP 状态码出现的次数。"""

STATUSES = ["200", "404", "200", "500", "404"]

if __name__ == "__main__":
    counts = {}
    for code in STATUSES:
        counts[code] = counts.get(code, 0) + 1
    print(counts)
''',
    ),
    (
        "merge_stats.py", "KeyError", "missing-key",
        "合并统计时，新出现的接口键还不存在",
        "用 setdefault 先建桶再合并",
        '''"""把两个服务实例的接口统计合并。"""

A = {"get": {"ok": 10}}
B = {"get": {"fail": 2}, "post": {"fail": 1}}


def merge(a, b):
    out = dict(a)
    for key, value in b.items():
        out[key].update(value)
    return out


if __name__ == "__main__":
    print(merge(A, B))
''',
        '''"""把两个服务实例的接口统计合并。"""

A = {"get": {"ok": 10}}
B = {"get": {"fail": 2}, "post": {"fail": 1}}


def merge(a, b):
    out = dict(a)
    for key, value in b.items():
        out.setdefault(key, {}).update(value)
    return out


if __name__ == "__main__":
    print(merge(A, B))
''',
    ),
    (
        "format_summary.py", "TypeError", "type-mismatch",
        "字符串拼接时直接把数字塞进去",
        "在拼接处显式 str()",
        '''"""格式化一条给运维看的汇总行。"""

SUMMARY = {"requests": 1280, "errors": 12}

if __name__ == "__main__":
    line = "requests=" + SUMMARY["requests"] + " errors=" + SUMMARY["errors"]
    print(line)
''',
        '''"""格式化一条给运维看的汇总行。"""

SUMMARY = {"requests": 1280, "errors": 12}

if __name__ == "__main__":
    line = (
        "requests="
        + str(SUMMARY["requests"])
        + " errors="
        + str(SUMMARY["errors"])
    )
    print(line)
''',
    ),
    (
        "check_threshold.py", "TypeError", "type-mismatch",
        "对一个数字调用了 len()",
        "直接比较大小，不要对数字取长度",
        '''"""判断队列长度是否超过阈值。"""

THRESHOLD = 5
queue_length = 42

if __name__ == "__main__":
    if len(queue_length) > THRESHOLD:
        print("over threshold")
    else:
        print("ok")
''',
        '''"""判断队列长度是否超过阈值。"""

THRESHOLD = 5
queue_length = 42

if __name__ == "__main__":
    if queue_length > THRESHOLD:
        print("over threshold")
    else:
        print("ok")
''',
    ),
    (
        "coerce_port.py", "TypeError", "type-mismatch",
        "拼 endpoint 时把端口（int）当字符串用",
        "拼接前转成字符串",
        '''"""把主机和端口拼成一个 endpoint。"""


def endpoint(host, port):
    return host + ":" + port


if __name__ == "__main__":
    print(endpoint("localhost", 8080))
''',
        '''"""把主机和端口拼成一个 endpoint。"""


def endpoint(host, port):
    return host + ":" + str(port)


if __name__ == "__main__":
    print(endpoint("localhost", 8080))
''',
    ),
    (
        "pick_server.py", "IndexError", "index-oob",
        "所有节点都不健康时，仍然取第 0 个",
        "取之前先判空，给出可读的兜底",
        '''"""从节点池里挑一个健康的节点。"""

SERVERS = [
    {"name": "alpha", "ok": False},
    {"name": "beta", "ok": False},
]


def pick(servers):
    healthy = [s for s in servers if s.get("ok")]
    return healthy[0]["name"]


if __name__ == "__main__":
    print(pick(SERVERS))
''',
        '''"""从节点池里挑一个健康的节点。"""

SERVERS = [
    {"name": "alpha", "ok": False},
    {"name": "beta", "ok": False},
]


def pick(servers):
    healthy = [s for s in servers if s.get("ok")]
    if not healthy:
        return "(无可用节点)"
    return healthy[0]["name"]


if __name__ == "__main__":
    print(pick(SERVERS))
''',
    ),
    (
        "split_path.py", "IndexError", "index-oob",
        "对没有目录的路径仍然取 [1]",
        "先查切分结果的长度",
        '''"""从相对路径里取出模块名。"""

FILES = ["README", "src/main.py"]


def module_name(path):
    parts = path.split("/")
    return parts[1].replace(".py", "")


if __name__ == "__main__":
    print(module_name(FILES[0]))
    print(module_name(FILES[1]))
''',
        '''"""从相对路径里取出模块名。"""

FILES = ["README", "src/main.py"]


def module_name(path):
    parts = path.split("/")
    if len(parts) < 2:
        return "(无模块)"
    return parts[1].replace(".py", "")


if __name__ == "__main__":
    print(module_name(FILES[0]))
    print(module_name(FILES[1]))
''',
    ),
    (
        "total_cost.py", "NameError", "undefined-name",
        "累加变量名拼错了（少了一个字母）",
        "把拼错的变量名改回来",
        '''"""算一批订单的总价。"""

PRICES = [19.9, 5.0, 12.5]

if __name__ == "__main__":
    total = 0
    for price in PRICES:
        totl += price
    print("total =", total)
''',
        '''"""算一批订单的总价。"""

PRICES = [19.9, 5.0, 12.5]

if __name__ == "__main__":
    total = 0
    for price in PRICES:
        total += price
    print("total =", total)
''',
    ),
    (
        "load_json.py", "ModuleNotFoundError", "import-missing",
        "标准库模块名拼错了",
        "改成正确的模块名并统一调用",
        '''"""读一段 JSON 文本并打印解析结果。"""

import jsno

if __name__ == "__main__":
    data = jsno.loads('{"ok": true, "count": 3}')
    print(data["count"])
''',
        '''"""读一段 JSON 文本并打印解析结果。"""

import json

if __name__ == "__main__":
    data = json.loads('{"ok": true, "count": 3}')
    print(data["count"])
''',
    ),
]


def run_source(name, src, capture_tb=False):
    """进程内执行，返回 (ok, exception_name, traceback_text)。沙箱禁子进程管道。"""
    import io
    from contextlib import redirect_stdout

    buf = io.StringIO()
    try:
        # 用**相对文件名**编译：tracebacks.json 会被提交进仓库，
        # 若带本机绝对路径（C:\Users\<你>\...）既泄露环境、又让 diff 到处是噪音。
        code = compile(src, os.path.join("buggy", name), "exec")
    except SyntaxError:
        return False, type(sys.exc_info()[1]).__name__, traceback.format_exc()
    try:
        with redirect_stdout(buf):
            exec(code, {"__name__": "__main__"})
    except BaseException as e:  # noqa: BLE001
        return False, type(e).__name__, traceback.format_exc() if capture_tb else ""
    return True, "", ""


def check():
    bad = 0
    tbs = {}
    print(f"{'文件':<24}{'期望':<20}{'实际':<20}{'fixed':<8}结论")
    for name, expect, family, _sym, _fix, buggy, fixed in SPECS:
        ok_b, got, _ = run_source(name, buggy)
        ok_f, got_f, _ = run_source(name, fixed)
        type_ok = (not ok_b) and got == expect
        if not (type_ok and ok_f):
            bad += 1
        print(f"{name:<24}{expect:<20}{(got or '(未抛)'):<20}{('干净' if ok_f else got_f):<8}{'OK' if type_ok and ok_f else 'FAIL'}")
    return bad, tbs


def trim_harness(tb):
    """去掉进程内 exec 产生的第一帧（本文件自己的帧）。

    为什么必须去掉：那一帧写着 `File "C:\\Users\\<你>\\...\\make_corpus.py"`——
    tracebacks.json 是要提交进仓库的，带本机绝对路径既泄露环境，也让它成为 diff 噪音。
    靠它解析不出任何东西：扩展只关心用户代码那一帧。
    """
    marker = '  File "buggy'
    i = tb.find(marker)
    if i < 0:
        return tb
    return "Traceback (most recent call last):\n" + tb[i:]


def write_all():
    os.makedirs(BUGGY, exist_ok=True)
    os.makedirs(FIXED, exist_ok=True)
    tbs = {}
    for name, _e, _f, _s, _x, buggy, fixed in SPECS:
        with open(os.path.join(BUGGY, name), "w", encoding="utf-8", newline="\n") as f:
            f.write(buggy)
        with open(os.path.join(FIXED, name), "w", encoding="utf-8", newline="\n") as f:
            f.write(fixed)
        # 导出真实 traceback：交给 Node 侧用扩展自己的解析器判族，验证语料落点对不对
        _, _, tb = run_source(name, buggy, capture_tb=True)
        tbs[name] = trim_harness(tb)
    with open(TRACEBACKS, "w", encoding="utf-8") as f:
        json.dump(tbs, f, ensure_ascii=False, indent=1)
    print(f"已写入 {len(SPECS)} 组文件到 buggy/ 与 fixed/，另导出 tracebacks.json")


def main():
    if "--check" not in sys.argv:
        write_all()
    bad, _ = check()
    if bad:
        print(f"\n{bad} 条不自洽，先修语料。")
        return 1
    print(f"\n{len(SPECS)}/{len(SPECS)} 自洽：buggy 抛对的异常，fixed 干净退出。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
