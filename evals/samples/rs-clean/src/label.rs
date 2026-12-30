/// 品物名を `max_chars` 文字までに縮める。縮めた場合は末尾に「…」を付ける。
pub fn short_name(name: &str, max_chars: usize) -> String {
    if name.chars().count() <= max_chars {
        return name.to_string();
    }
    let head: String = name.chars().take(max_chars).collect();
    format!("{head}…")
}
