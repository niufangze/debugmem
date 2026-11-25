# case20 | 期望异常: IndentationError | 根因族: syntax
# 现象: 函数体没有缩进
# 改法: 给函数体缩进

def f():
    return 1


print(f())
