"""读取数据库配置，输出超时时间。"""

CONFIG = {"host": "localhost", "port": 5432}


def load_timeout(cfg):
    return cfg.get("timeout", 30)


if __name__ == "__main__":
    print("timeout =", load_timeout(CONFIG))
