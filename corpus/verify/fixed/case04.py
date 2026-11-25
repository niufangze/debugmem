# case04 | 期望异常: TypeError | 根因族: null-deref
# 现象: None 参与算术运算（空值不是类型错）
# 改法: 用 (count or 0) 兜底后再运算

count = None
total = (count or 0) + 1
print(total)
