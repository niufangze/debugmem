"""从相对路径里取出模块名。"""

FILES = ["README", "src/main.py"]


def module_name(path):
    parts = path.split("/")
    if len(parts) < 2:
        return "(无模块)"
    return parts[1].replace(".py", "")


if __name__ == "__main__":
    print(module_name(FILES[0]))
    print(module_name(FILES[1]))
