from shop.orders import add_line, new_order
from shop.report import summary

order = new_order("佐藤")
add_line(order, "ノート", 200, 3)
print(summary(order))
