# case01 | 期望异常: AttributeError | 根因族: null-deref
# 现象: 对可能为 None 的返回值直接取属性
# 改法: 访问前判空，给一个空字符串兜底

def get_user():
    return None


user = get_user()
print(user.name if user is not None else "(空)")
