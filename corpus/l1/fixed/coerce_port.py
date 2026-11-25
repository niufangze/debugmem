"""把主机和端口拼成一个 endpoint。"""


def endpoint(host, port):
    return host + ":" + str(port)


if __name__ == "__main__":
    print(endpoint("localhost", 8080))
