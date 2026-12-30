from dataclasses import dataclass


@dataclass(frozen=True)
class Line:
    name: str
    unit_price: int
    quantity: int

    def __post_init__(self):
        if isinstance(self.quantity, bool) or not isinstance(self.quantity, int) or self.quantity < 1:
            raise ValueError(f"数量が正しくありません: {self.name}")


@dataclass
class Order:
    customer: str
    lines: list
