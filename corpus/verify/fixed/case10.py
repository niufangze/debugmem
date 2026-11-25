# case10 | 期望异常: KeyError | 根因族: missing-key
# 现象: 配置项缺失时直接下标访问
# 改法: 给默认值：config.get("port", 8080)

config = {"host": "localhost"}
print(config.get("port", 8080))
