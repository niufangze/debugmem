# case12 | 期望异常: IndexError | 根因族: index-oob
# 现象: 列表下标越界
# 改法: 取之前先查长度

rows = [1, 2]
print(rows[5] if len(rows) > 5 else None)
