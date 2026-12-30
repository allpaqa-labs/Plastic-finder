use std::collections::BTreeMap;

#[derive(Debug, PartialEq, Eq)]
pub enum StockError {
    EmptyName,
    NotEnough,
    TooMany,
}

#[derive(Debug, Default)]
pub struct Inventory {
    items: BTreeMap<String, u32>,
}

impl Inventory {
    pub fn new() -> Self {
        Self::default()
    }

    /// 入庫する。
    pub fn add(&mut self, name: &str, count: u32) -> Result<(), StockError> {
        if name.is_empty() {
            return Err(StockError::EmptyName);
        }
        let next = self
            .quantity(name)
            .checked_add(count)
            .ok_or(StockError::TooMany)?;
        self.items.insert(name.to_string(), next);
        Ok(())
    }

    /// 出庫する。在庫が足りなければ何も変えない。
    pub fn remove(&mut self, name: &str, count: u32) -> Result<(), StockError> {
        let next = self
            .quantity(name)
            .checked_sub(count)
            .ok_or(StockError::NotEnough)?;
        if let Some(current) = self.items.get_mut(name) {
            *current = next;
        }
        Ok(())
    }

    pub fn quantity(&self, name: &str) -> u32 {
        self.items.get(name).copied().unwrap_or(0)
    }

    /// 必要数に対して足りない数。足りていれば0。
    pub fn shortage(&self, name: &str, required: u32) -> u32 {
        required.saturating_sub(self.quantity(name))
    }

    /// 在庫数が基準以下かどうか。
    pub fn is_low(&self, name: &str, threshold: u32) -> bool {
        self.quantity(name) <= threshold
    }

    /// 品物名の順に並んだ在庫。
    pub fn entries(&self) -> impl Iterator<Item = (&str, u32)> {
        self.items
            .iter()
            .map(|(name, &count)| (name.as_str(), count))
    }
}
