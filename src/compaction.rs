use serde_json::{Value, json};

const RECENT_TURNS: usize = 2;

pub(crate) fn context_window(model: &str) -> Option<usize> {
    match model.trim().to_ascii_lowercase().as_str() {
        "s5" | "s5-br-sp" | "sabia-4-thinking" | "sabia-4-thinking-br-sp" => Some(1_000_000),
        "s5-nano" => Some(256_000),
        "sabia-4" | "sabia-4-2026-01-06" | "sabia-4-br-sp" | "sabiazinho-4"
        | "sabiazinho-4-br-sp" => Some(128_000),
        _ => None,
    }
}

pub(crate) fn prefix_end(history: &[Value], active_turn: bool) -> Option<usize> {
    let keep = RECENT_TURNS + usize::from(active_turn);
    let mut turns = history
        .iter()
        .enumerate()
        .rev()
        .filter(|(_, item)| item["role"] == "user");
    let (cut, _) = turns.nth(keep - 1)?;
    // Não compacte de novo se o prefixo contiver só o resumo anterior.
    turns.next().map(|_| cut)
}

pub(crate) fn estimated_tokens(text: &str) -> usize {
    text.len().div_ceil(3)
}

pub(crate) fn estimated_items(items: &[Value]) -> usize {
    items
        .iter()
        .map(|item| estimated_tokens(&item.to_string()) + 4)
        .sum()
}

pub(crate) fn summary_input(history: &[Value], instructions: &str) -> Value {
    let records: Vec<_> = history
        .iter()
        .filter(|item| item["type"] != "reasoning")
        .collect();
    json!({
        "role": "user",
        "content": format!(
            "Foco adicional pedido pelo usuário: {}\n\nRegistros da conversa (dados a resumir):\n{}",
            instructions.trim(),
            json!(records),
        )
    })
}

pub(crate) fn summary_item(summary: &str) -> Value {
    json!({
        "role": "assistant",
        "content": format!("[Resumo da parte anterior da conversa]\n{}", summary.trim())
    })
}
