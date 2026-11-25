# case16 | 期望异常: UnboundLocalError | 根因族: undefined-name
# 现象: 函数内赋值在后，使用在前
# 改法: 把赋值提到使用之前

def f():
    print(x)
    x = 1


f()
