# case14 | 期望异常: IndexError | 根因族: index-oob
# 现象: 空列表取第 0 个
# 改法: 取之前判空：items[0] if items else None

items = []
print(items[0] if items else None)
