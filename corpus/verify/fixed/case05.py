# case05 | 期望异常: TypeError | 根因族: type-mismatch
# 现象: int 与 str 直接相加
# 改法: 显式转换：str(1) + "a"

print(str(1) + "a")
