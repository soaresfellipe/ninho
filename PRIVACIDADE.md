# Privacidade no ninho

O ninho não envia telemetria de uso. Para responder, ele envia à API configurada os prompts, o histórico necessário à conversa, as instruções do projeto e resultados de ferramentas que o modelo solicitou. Esses resultados podem conter trechos de arquivos ou saída de comandos. A chave autentica a requisição; prefira fornecê-la via `MARITACA_API_KEY`.

O provedor padrão é a [Maritaca AI](https://www.maritaca.ai/). O CLI pede `store: false` na Responses API, mas isso não substitui os termos de tratamento e retenção do provedor. Se usar `--base-url` ou `NINHO_BASE_URL`, confirme quem controla o servidor: ele recebe o conteúdo e o cabeçalho de autenticação.

O modo interativo mantém o histórico de entrada no arquivo `history.txt` junto à configuração local, conforme o [README](README.md#configuração). O arquivo não é criptografado pelo ninho. Para removê-lo, feche o CLI antes e exclua apenas `history.txt`. Configuração e outros dados locais não são apagados nesse processo.

Antes de usar o ninho em um projeto com dados pessoais ou segredos, verifique o que a sua organização pode enviar ao provedor. Revise as prévias de ferramentas, evite `--auto` quando não puder revisar os efeitos e use dados sintéticos ao compartilhar logs, capturas ou exemplos. A confirmação de acesso a arquivos fora do projeto não é um filtro de dados: conteúdo dentro do projeto também pode chegar ao modelo.
