# case18 | 期望异常: ImportError | 根因族: import-missing
# 现象: 从模块里导入了一个不存在的名字
# 改法: 换成确实存在的名字

from os.path import not_a_real_name
print(not_a_real_name)
