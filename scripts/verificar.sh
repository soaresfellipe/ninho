#!/bin/sh
# Comando único de verificação do ninho: roda igual na máquina e no CI.
set -eu

cargo fmt --all -- --check
cargo check --locked --all-targets
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked --all-targets
cargo build --locked
