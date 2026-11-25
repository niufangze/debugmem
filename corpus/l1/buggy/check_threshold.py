"""判断队列长度是否超过阈值。"""

THRESHOLD = 5
queue_length = 42

if __name__ == "__main__":
    if len(queue_length) > THRESHOLD:
        print("over threshold")
    else:
        print("ok")
