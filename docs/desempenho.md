# Medir desempenho local

O benchmark de sanitização mede o processamento de saída de linha de comando, com texto acentuado, tabulações e marcação de cor ANSI. Compara entradas de 64 e 2048 linhas e não usa rede nem credenciais.

```sh
cargo bench --locked --bench sanitizacao
```

Veja no terminal a duração e a taxa de processamento. Para comparar branches, use o mesmo hardware e a mesma versão do Rust. O workflow **Benchmark** guarda a saída para diagnóstico, sem falhar por oscilações de desempenho nos runners compartilhados.
