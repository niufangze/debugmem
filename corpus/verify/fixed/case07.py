# case07 | 期望异常: TypeError | 根因族: type-mismatch
# 现象: len() 收到了没有长度概念的对象
# 改法: len 只接受可求长度的对象

print(len("5"))
