"""算一批订单的总价。"""

PRICES = [19.9, 5.0, 12.5]

if __name__ == "__main__":
    total = 0
    for price in PRICES:
        total += price
    print("total =", total)
