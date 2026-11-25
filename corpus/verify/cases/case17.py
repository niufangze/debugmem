# case17 | 期望异常: ModuleNotFoundError | 根因族: import-missing
# 现象: 导入了一个不存在的包
# 改法: 换成实际存在的模块（真实场景是装包/改导入路径）

import totally_missing_pkg_xyz
print(totally_missing_pkg_xyz)
