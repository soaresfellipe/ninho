# SWE-bench Multilingual para o Ninho

Ferramenta de medição: roda o Ninho contra tarefas reais do
[SWE-bench Multilingual](https://huggingface.co/datasets/SWE-bench/SWE-bench_Multilingual)
dentro de um sandbox [InstaBox](https://instabox.sh), corrige com o harness oficial
e devolve taxa de resolução e custo em BRL.

Não é um teste da suíte do Ninho e não roda no `bun test`: é medição externa, com
Docker e uma máquina à parte.

## O que o número significa

Cada tarefa entrega um repositório numa versão antiga e um problema real. O que conta é o
patch fazer os testes que o dataset aponta como alvo passarem, sem quebrar os testes de
regressão. A correção usa o `eval_script` de cada instância, escrito pelos autores do
benchmark, e os parsers de log do pacote oficial `swebench`.

## Requisitos

- `instabox` CLI autenticado e um sandbox com Docker (o padrão de 4 vCPU / 8 GiB serve).
- Python 3.11+ com o pacote oficial: `pip install swebench`.
- Bun no checkout do Ninho para gerar o binário.
- Uma `MARITACA_API_KEY` em arquivo ou variável de ambiente.

## Preparo do box

1. Suba o sandbox e aponte o Docker para o disco grande, porque as imagens chegam a
   6,8 GiB e o disco raiz não cresce:

   ```sh
   instabox start ninho-eval
   instabox exec ninho-eval -- bash -c 'echo "{\"data-root\":\"/data/docker\"}" | sudo tee /etc/docker/daemon.json && sudo systemctl restart docker'
   ```

   Atenção: com o snapshotter do containerd, as imagens continuam no disco raiz
   (`/var/lib/containerd`). Na prática cabe uma imagem por vez nos repositórios grandes, e o
   runner apaga a imagem de cada tarefa quando o disco aperta.

2. Compile e leve o binário do Ninho para o box:

   ```sh
   bun build src/index.ts --compile --outfile dist/ninho
   instabox ssh ninho-eval -- 'mkdir -p /data/ninho && cat > /data/ninho/ninho && chmod +x /data/ninho/ninho' < dist/ninho
   ```

## Rodando

```sh
cd tools/swebench
python3 fetch_instances.py --out instances.json        # 43 tarefas de TypeScript/JS
python3 runner.py --box ninho-eval upload --all
python3 runner.py --box ninho-eval batch --all --workers 2 \
  --key-file ~/.config/ninho/maritaca.key --max-steps 200 --agent-timeout 900
python3 runner.py --root . report
```

Saídas, no diretório de `--root`:

- `state.json`: uma linha por instância (resolvida, passos, custo, status dos testes).
- `results/<instância>/`: prompt, patch, log de teste, `out.json` do Ninho e controle.
- `report.json`, `preds.json`, `preds.jsonl`: patches no formato do harness oficial.

O orçamento declarado do agente é `--max-steps` (padrão 200) e `--agent-timeout`
(padrão 900 s). O runner é resumível: `batch` só roda o que ainda não foi baixado.

## Controle contra falso positivo

Antes de confiar no número, rode uma instância já resolvida sem o patch do modelo:

```sh
python3 runner.py --box ninho-eval control preactjs__preact-3689
```

O `control.log` gravado em `results/<instância>/` deve mostrar os testes alvo falhando.
Se passarem mesmo sem patch, o problema está na correção, não no modelo.

## Limites conhecidos

- `instabox exec` corta a saída perto de 1 MiB, então os artefatos descem em partes de
  640 kB.
- `instabox exec` tem teto de 600 s por chamada: a execução longa vai como job destacado
  (`exec --background` + `jobs wait`).
- No plano gratuito o sandbox pausa a cada 120 min de execução; `instabox stop` seguido de
  `start` abre uma janela nova e o runner continua de onde parou.
- Imagens do SWE-bench são grandes (1 a 6,8 GiB). Rodar com mais de dois workers estoura o
  disco fácil.

## Primeira medição

Ver [RELATORIO.md](RELATORIO.md): 32 de 43 tarefas resolvidas (74,4%) com 43 tarefas de
TypeScript e JavaScript, R$ 6,08 de inferência no total.
