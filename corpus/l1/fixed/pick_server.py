"""从节点池里挑一个健康的节点。"""

SERVERS = [
    {"name": "alpha", "ok": False},
    {"name": "beta", "ok": False},
]


def pick(servers):
    healthy = [s for s in servers if s.get("ok")]
    if not healthy:
        return "(无可用节点)"
    return healthy[0]["name"]


if __name__ == "__main__":
    print(pick(SERVERS))
