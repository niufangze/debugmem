"""统计各个 HTTP 状态码出现的次数。"""

STATUSES = ["200", "404", "200", "500", "404"]

if __name__ == "__main__":
    counts = {}
    for code in STATUSES:
        counts[code] = counts.get(code, 0) + 1
    print(counts)
