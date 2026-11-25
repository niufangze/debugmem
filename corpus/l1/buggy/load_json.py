"""读一段 JSON 文本并打印解析结果。"""

import jsno

if __name__ == "__main__":
    data = jsno.loads('{"ok": true, "count": 3}')
    print(data["count"])
