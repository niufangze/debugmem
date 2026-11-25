# case03 | 期望异常: AttributeError | 根因族: null-deref
# 现象: 容器初值是 None，却直接 append
# 改法: 先判空再 append，或把初值改成 []

items = None
if items is None:
    items = []
items.append(1)
print(items)
