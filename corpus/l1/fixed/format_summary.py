"""格式化一条给运维看的汇总行。"""

SUMMARY = {"requests": 1280, "errors": 12}

if __name__ == "__main__":
    line = (
        "requests="
        + str(SUMMARY["requests"])
        + " errors="
        + str(SUMMARY["errors"])
    )
    print(line)
