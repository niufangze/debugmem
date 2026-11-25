# case06 | 期望异常: TypeError | 根因族: type-mismatch
# 现象: 拼接时把 int 当 str 用
# 改法: 在边界处转换一次："年龄: " + str(age)

age = 18
print("年龄: " + str(age))
