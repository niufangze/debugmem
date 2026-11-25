"""把两个服务实例的接口统计合并。"""

A = {"get": {"ok": 10}}
B = {"get": {"fail": 2}, "post": {"fail": 1}}


def merge(a, b):
    out = dict(a)
    for key, value in b.items():
        out.setdefault(key, {}).update(value)
    return out


if __name__ == "__main__":
    print(merge(A, B))
