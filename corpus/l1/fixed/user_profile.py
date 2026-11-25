"""打印一个用户的小档案。"""


class User:
    def __init__(self, name, email):
        self.name = name
        self.email = email


if __name__ == "__main__":
    u = User("ada", "ada@example.com")
    print(u.name)
