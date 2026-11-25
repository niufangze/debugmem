"""把采集到的标签统一成小写、去空格。"""

RAW_TAGS = ["  api ", None, " web "]


def normalize(tags):
    return [(t or "").strip().lower() for t in tags]


if __name__ == "__main__":
    print(normalize(RAW_TAGS))
