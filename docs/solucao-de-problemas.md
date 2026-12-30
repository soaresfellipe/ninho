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
