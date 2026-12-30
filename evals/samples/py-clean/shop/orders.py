from shop.models import Line, Order


def new_order(customer, lines=None):
    return Order(customer, [] if lines is None else list(lines))


def add_line(order, name, unit_price, quantity):
    order.lines.append(Line(name, unit_price, quantity))


def total(order):
    return sum(line.unit_price * line.quantity for line in order.lines)
