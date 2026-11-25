# case13 | 期望异常: IndexError | 根因族: type-mismatch
# 现象: format 占位符比实参多（不是列表越界）
# 改法: 占位符与实参数量对齐

print("{} {}".format("a", ""))
