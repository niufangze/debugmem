"""算平均响应耗时。失败的请求耗时记作 None。"""

SAMPLES = [120, None, 340, 210]


def average(samples):
    total = 0
    used = 0
    for value in samples:
        if value is None:
            continue
        total += value
        used += 1
    return total / used


if __name__ == "__main__":
    print(average(SAMPLES))
