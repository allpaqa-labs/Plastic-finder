use crate::inventory::Inventory;
use crate::label::short_name;

const NAME_CHARS: usize = 12;
const LOW_STOCK: u32 = 3;

/// 一覧をページに分けて返す。
///
/// # Panics
///
/// `per_page` が0の場合。
pub fn pages(inventory: &Inventory, per_page: usize) -> Vec<Vec<String>> {
    assert!(per_page > 0, "per_page は1以上");
    let lines: Vec<String> = inventory
        .entries()
        .map(|(name, count)| line(inventory, name, count))
        .collect();
    (0..page_count(lines.len(), per_page))
        .map(|page| {
            lines
                .iter()
                .skip(page * per_page)
                .take(per_page)
                .cloned()
                .collect()
        })
        .collect()
}

fn line(inventory: &Inventory, name: &str, count: u32) -> String {
    let mark = if inventory.is_low(name, LOW_STOCK) {
        " (残りわずか)"
    } else {
        ""
    };
    format!("{}: {count}{mark}", short_name(name, NAME_CHARS))
}

fn page_count(total: usize, per_page: usize) -> usize {
    total.div_ceil(per_page)
}
