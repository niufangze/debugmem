"""统计访问日志里每个网段出现了多少次。"""

LOGS = [
    {"ip": "10.0.0.1", "status": 200},
    {"ip": None, "status": 500},
    {"ip": "10.0.0.2", "status": 200},
    {"ip": "10.0.0.1", "status": 404},
]


def top_subnets(logs):
    counts = {}
    for row in logs:
        ip = row.get("ip")
        if not ip:
            continue
        subnet = ip.split(".")[0]
        counts[subnet] = counts.get(subnet, 0) + 1
    return counts


if __name__ == "__main__":
    print(top_subnets(LOGS))
