# case11 | 期望异常: KeyError | 根因族: missing-key
# 现象: 计数器的键还没初始化就 += 1
# 改法: counts["y"] = counts.get("y", 0) + 1

counts = {"x": 1}
counts["y"] = counts.get("y", 0) + 1
print(counts)
