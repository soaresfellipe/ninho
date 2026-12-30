use std::hint::black_box;

use criterion::{BenchmarkId, Criterion, Throughput, criterion_group, criterion_main};
use ninho::sanitize::sanitize_terminal;

fn sanitizacao(c: &mut Criterion) {
    let mut grupo = c.benchmark_group("sanitizacao");
    let linha = "\x1b[33mSaída com acentuação\x1b[0m\tvalor\r\n";

    for linhas in [64, 2048] {
        let entrada = linha.repeat(linhas);
        grupo.throughput(Throughput::Bytes(entrada.len() as u64));
        grupo.bench_with_input(BenchmarkId::from_parameter(linhas), &entrada, |b, texto| {
            b.iter(|| sanitize_terminal(black_box(texto)));
        });
    }
    grupo.finish();
}

criterion_group!(benches, sanitizacao);
criterion_main!(benches);
