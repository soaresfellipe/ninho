# Privacidade no ninho

O ninho não envia telemetria de uso. Para responder, ele envia à API configurada os prompts, o histórico necessário à conversa, as instruções do projeto e resultados de ferramentas que o modelo solicitou. Esses resultados podem conter trechos de arquivos ou saída de comandos. A chave autentica a requisição; prefira fornecê-la via `MARITACA_API_KEY`.

O provedor padrão é a [Maritaca AI](https://www.maritaca.ai/). O CLI pede `store: false` na Responses API, mas isso não substitui os termos de tratamento e retenção do provedor. Se usar `--base-url` ou `NINHO_BASE_URL`, confirme quem controla o servidor: ele recebe o conteúdo e o cabeçalho de autenticação.

## Histórico de entrada

A interface interativa em tela cheia mantém o histórico de entrada nestes caminhos:

- Windows: `%APPDATA%\ninho\history.txt`.
- Linux e macOS: `$XDG_CONFIG_HOME/ninho/history.txt` ou, se `XDG_CONFIG_HOME` não estiver definida, `~/.config/ninho/history.txt`.

`NINHO_CONFIG` só altera a localização do TOML, não a do histórico. O ninho não criptografa esse arquivo. Para apagá-lo, feche o CLI e exclua apenas `history.txt`. Isso não apaga o TOML nem outros dados locais.

## Sessões salvas

O ninho salva sessões em arquivos JSONL locais, separados pela pasta em que o ninho foi aberto:

- Windows: `%APPDATA%\ninho\sessoes`.
- Linux e macOS: `$XDG_CONFIG_HOME/ninho/sessoes` ou, sem essa variável, `~/.config/ninho/sessoes`.

Os arquivos podem conter mensagens, trechos de arquivos, resultados de ferramentas, raciocínio devolvido pelo modelo e estatísticas de uso. O ninho não criptografa esses arquivos. A chave da API não é gravada. Ao retomar, a API recebe o contexto necessário, como numa sessão sem interrupção. A Maritaca só aceita o raciocínio criptografado do S5 na mesma conta; se rejeitá-lo, o ninho avisa e reenvia a conversa sem o raciocínio salvo.

`/nova` e `/limpar` não apagam a sessão anterior. `ninho sessoes --limpar` apaga sessões inativas há mais de 30 dias. Para remover uma sessão mais recente, feche o ninho e exclua o arquivo JSONL correspondente. Isso não apaga `history.txt`, nem altera a retenção do provedor.

## Diagnóstico local opcional

Quando você fornece `--log ARQUIVO` ou `NINHO_LOG`, o ninho cria um arquivo local JSONL. Ele grava horário e categorias de eventos predefinidas, sem chaves, prompts, trechos de arquivos, URLs ou mensagens originais do servidor. O arquivo não é enviado a lugar algum e pode ser excluído depois da análise.

Use uma pasta privada fora do repositório. No Unix, o ninho solicita permissões `0600`; no Windows, o arquivo herda as permissões da pasta, então evite pastas compartilhadas. Cada arquivo tem limite de 1 MiB e permanece no disco até você excluí-lo.

## Antes de compartilhar informações

Antes de usar o ninho em um projeto com dados pessoais ou segredos, verifique o que a sua organização pode enviar ao provedor. Revise as prévias de ferramentas, evite `--auto` quando não puder revisar os efeitos e use dados sintéticos ao compartilhar logs, capturas ou exemplos. A confirmação de acesso a arquivos fora do projeto não é um filtro de dados: conteúdo dentro do projeto também pode chegar ao modelo.
