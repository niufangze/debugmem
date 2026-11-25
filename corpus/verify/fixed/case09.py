# case09 | 期望异常: KeyError | 根因族: missing-key
# 现象: 字典取一个不存在的键
# 改法: 用 d.get("b") 而不是 d["b"]

d = {"a": 1}
print(d.get("b"))
