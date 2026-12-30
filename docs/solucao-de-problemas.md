# Solução de problemas

| Sintoma | O que verificar |
| --- | --- |
| `401` ou chave inexistente | Verifique se `MARITACA_API_KEY` foi definida no mesmo terminal, sem imprimir o valor. Se usa TOML, confira se é o arquivo que vale conforme a ordem descrita no [README](../README.md#configuração). Gere outra chave se ela tiver sido exposta. |
| `403` | Confirme a permissão da chave para a conta e o modelo selecionado. |
| `429`, timeout ou interrupção de stream | O cliente repete apenas erros transitórios antes da resposta; reduza a frequência e verifique conectividade, proxy ou disponibilidade da API. Sem `response.completed`, a resposta é incompleta: confira os arquivos alterados antes de repetir uma tarefa. |
| `-p` negou escrita ou shell | Sem um terminal interativo, essas operações requerem `--auto`. Prefira iniciar em modo interativo se precisar aprovar cada ação. |
| A interface abriu em modo texto | A tela cheia exige entrada e saída em um terminal e não abre com `TERM=dumb` ou `NINHO_PLAIN=1`. Para copiar texto sem sair da tela cheia, use `/mouse` para liberar a seleção do terminal. |
| Erro de configuração e saída 2 | Compare nomes e valores com [`config.example.toml`](../config.example.toml), a precedência no [README](../README.md#configuração) e a saída de `ninho --help`. |
| Teste falha ao abrir conexão | Os testes não exigem chave real, mas precisam de acesso ao loopback para a API simulada. Confira as restrições do ambiente. |

Se continuar acontecendo, registre a versão de `ninho --version`, o sistema operacional e o menor exemplo com arquivos e prompts fictícios. Não publique chaves, dados pessoais, históricos ou logs integrais.

## Gerar um rascunho de relato

1. Reproduza com `ninho --log "<pasta-privada>/diagnostico.log"`, usando um arquivo que ainda não exista, fora do repositório. O formato é JSONL, com categorias de erros, não os textos do servidor. Para escolher o arquivo por variável de ambiente, use `NINHO_LOG`; `--log` tem prioridade. No Windows, escolha uma pasta privada, pois o log herda as permissões dela.
2. Rode `ninho relatar-erro --log "<pasta-privada>/diagnostico.log"`. O comando imprime um rascunho em Markdown com a última falha identificada, versão do CLI e sistema. Ele não usa a chave da Maritaca nem envia ou publica nada. Sem um arquivo indicado, imprime um modelo em branco.
3. Revise o texto e acrescente passos com dados fictícios. Se quiser compartilhar, abra uma [issue](https://github.com/soaresfellipe/ninho/issues/new/choose) manualmente (falhas de segurança: veja a [política](../SECURITY.md)).

Ao atingir 1 MiB, o ninho para de registrar eventos e avisa ao encerrar. O arquivo continua legível pelo comando. Não há rotação nem exclusão automática: escolha outro nome para uma nova sessão e apague os logs depois de usá-los.
