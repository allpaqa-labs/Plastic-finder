use stock::inventory::{Inventory, StockError};
use stock::report::pages;

fn main() -> Result<(), StockError> {
    let mut inventory = Inventory::new();
    inventory.add("notebook", 12)?;
    inventory.add("pencil", 3)?;
    inventory.remove("pencil", 1)?;
    println!("不足: {}", inventory.shortage("pencil", 10));
    for (number, page) in pages(&inventory, 2).iter().enumerate() {
        println!("--- {} ---", number + 1);
        for line in page {
            println!("{line}");
        }
    }
    Ok(())
}
