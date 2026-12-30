from shop.orders import total


def summary(order):
    return f"{order.customer}: {len(order.lines)}件 {total(order):,}円"
