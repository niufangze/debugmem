# case02 | 期望异常: AttributeError | 根因族: null-deref
# 现象: 查询结果为空时仍然调用 .strip()
# 改法: 兼容 None 返回：(find_name() or "").strip()

def find_name():
    return None


print((find_name() or "").strip())
