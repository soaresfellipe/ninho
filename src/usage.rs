//! Preços e contagem de tokens/custo em reais.

use serde_json::Value;

pub const DEFAULT_BASE_URL: &str = "https://chat.maritaca.ai/api";

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Price {
    /// R$ por 1 milhão de tokens de entrada.
    pub input: f64,
    /// R$ por 1 milhão de tokens de saída.
    pub output: f64,
    /// R$ por 1 milhão de tokens de entrada em cache.
    pub cached_input: f64,
}

/// Preços por 1M de tokens conforme https://docs.maritaca.ai/en/precos.
pub fn pricing_for(model: &str) -> Option<Price> {
    let p = match model.trim().to_ascii_lowercase().as_str() {
        "s5" => Price {
            input: 0.50,
            output: 2.50,
            cached_input: 0.05,
        },
        "s5-br-sp" => Price {
            input: 0.65,
            output: 3.25,
            cached_input: 0.065,
        },
        "s5-nano" => Price {
            input: 0.10,
            output: 0.60,
            cached_input: 0.01,
        },
        "sabia-4-thinking" => Price {
            input: 5.00,
            output: 40.00,
            cached_input: 1.25,
        },
        "sabia-4-thinking-br-sp" => Price {
            input: 6.50,
            output: 52.00,
            cached_input: 1.63,
        },
        "sabia-4" | "sabia-4-2026-01-06" => Price {
            input: 5.00,
            output: 20.00,
            cached_input: 1.25,
        },
        "sabia-4-br-sp" => Price {
            input: 6.50,
            output: 26.00,
            cached_input: 1.63,
        },
        "sabiazinho-4" | "sabiazinho-4-2026-01-06" | "sabia-4-small" | "sabiazim-4" => Price {
            input: 1.00,
            output: 4.00,
            cached_input: 0.25,
        },
        "sabiazinho-4-br-sp" => Price {
            input: 1.30,
            output: 5.20,
            cached_input: 0.33,
        },
        _ => return None,
    };
    Some(p)
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct TokenUsage {
    pub input_tokens: u64,
    pub cached_tokens: u64,
    pub output_tokens: u64,
    pub reasoning_tokens: u64,
}

impl TokenUsage {
    pub fn add(&mut self, other: &TokenUsage) {
        self.input_tokens += other.input_tokens;
        self.cached_tokens += other.cached_tokens;
        self.output_tokens += other.output_tokens;
        self.reasoning_tokens += other.reasoning_tokens;
    }

    /// Custo em R$. Tokens em cache têm preço reduzido; o restante da entrada
    /// e a saída (incluindo tokens de raciocínio, já contados na saída) seguem a tabela.
    pub fn cost_brl(&self, price: &Price) -> f64 {
        let cached = self.cached_tokens.min(self.input_tokens) as f64;
        let uncached = self.input_tokens.saturating_sub(self.cached_tokens) as f64;
        (uncached * price.input
            + cached * price.cached_input
            + self.output_tokens as f64 * price.output)
            / 1_000_000.0
    }

    pub fn total_tokens(&self) -> u64 {
        self.input_tokens + self.output_tokens
    }

    pub fn from_response_usage(usage: &Value) -> TokenUsage {
        let field = |v: &Value, key: &str| v.get(key).and_then(Value::as_u64);
        let input = field(usage, "input_tokens")
            .or_else(|| field(usage, "prompt_tokens"))
            .unwrap_or(0);
        let output = field(usage, "output_tokens")
            .or_else(|| field(usage, "completion_tokens"))
            .unwrap_or(0);
        let cached = usage
            .get("input_tokens_details")
            .and_then(|d| field(d, "cached_tokens"))
            .or_else(|| {
                usage
                    .get("prompt_tokens_details")
                    .and_then(|d| field(d, "cached_tokens"))
            })
            .unwrap_or(0);
        let reasoning = usage
            .get("output_tokens_details")
            .and_then(|d| field(d, "reasoning_tokens"))
            .or_else(|| {
                usage
                    .get("completion_tokens_details")
                    .and_then(|d| field(d, "reasoning_tokens"))
            })
            .unwrap_or(0);
        TokenUsage {
            input_tokens: input,
            cached_tokens: cached,
            output_tokens: output,
            reasoning_tokens: reasoning,
        }
    }
}

/// Formata valor em reais no padrão brasileiro (vírgula decimal, no mínimo
/// duas casas e sem zeros à direita além disso: R$ 0,0034, R$ 0,50, R$ 1,50).
pub fn format_brl(value: f64) -> String {
    let s = format!("{value:.6}");
    let (int_part, frac_part) = s.split_once('.').unwrap_or((s.as_str(), ""));
    let mut frac = frac_part.trim_end_matches('0').to_string();
    while frac.len() < 2 {
        frac.push('0');
    }
    format!("R$ {int_part},{frac}")
}

/// Formata inteiro com separador de milhar (ponto).
pub fn format_int(n: u64) -> String {
    let digits = n.to_string();
    let mut out = String::new();
    for (i, ch) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            out.push('.');
        }
        out.push(ch);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn calcula_custo_s5() {
        let price = pricing_for("S5").unwrap();
        let usage = TokenUsage {
            input_tokens: 1_000_000,
            cached_tokens: 0,
            output_tokens: 1_000_000,
            reasoning_tokens: 400_000,
        };
        assert!((usage.cost_brl(&price) - 3.0).abs() < 1e-9);
    }

    #[test]
    fn tokens_em_cache_tem_preco_reduzido() {
        let price = pricing_for("s5-nano").unwrap();
        let usage = TokenUsage {
            input_tokens: 1_000_000,
            cached_tokens: 1_000_000,
            output_tokens: 0,
            reasoning_tokens: 0,
        };
        assert!((usage.cost_brl(&price) - 0.01).abs() < 1e-9);
    }

    #[test]
    fn modelo_desconhecido_nao_tem_preco() {
        assert!(pricing_for("modelo-inexistente").is_none());
        assert!(pricing_for("s5").is_some());
        assert!(pricing_for("S5-NANO").is_some());
    }

    #[test]
    fn le_usage_da_resposta() {
        let usage = TokenUsage::from_response_usage(&json!({
            "input_tokens": 61,
            "output_tokens": 812,
            "total_tokens": 873,
            "input_tokens_details": {"cached_tokens": 10},
            "output_tokens_details": {"reasoning_tokens": 790}
        }));
        assert_eq!(
            usage,
            TokenUsage {
                input_tokens: 61,
                cached_tokens: 10,
                output_tokens: 812,
                reasoning_tokens: 790
            }
        );
    }

    #[test]
    fn formata_reais_e_inteiros() {
        assert_eq!(format_brl(1.5), "R$ 1,50");
        assert_eq!(format_brl(0.0034), "R$ 0,0034");
        assert_eq!(format_brl(0.0), "R$ 0,00");
        assert_eq!(format_int(1234567), "1.234.567");
        assert_eq!(format_int(42), "42");
    }
}
