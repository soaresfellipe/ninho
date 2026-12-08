---
name: dados-brasil
description: Pesquisa e cruzamento de dados oficiais brasileiros (IBGE, BCB, IPEA, Planalto) com ninho-data-ocean e ninho-search filtrado.
---

# Dados oficiais do Brasil (IBGE, BCB, IPEA, Planalto)

## Fontes e ferramentas

- Pesquisa web restrita a fontes oficiais: `ninho-search "<query>" --allow
  gov.br,bcb.gov.br,ibge.gov.br,ipea.gov.br,planalto.gov.br`. Só amplie o
  filtro com justificativa explícita ao usuário (ex.: imprensa para contexto,
  nunca para o número final).
- Cruzamento e cálculo: `ninho-data-ocean "<pergunta>" --out resposta.md`
  (roteia para `sabia-4-thinking` com `data_ocean` + `code_execution`). Use
  para séries temporais, agregações e comparações — não faça contas de série
  longa "de cabeça" no loop principal.
- Toda resposta de dados precisa de rastreabilidade: instituição, dataset,
  URL e data de referência. Sem fonte, não é dado — é palpite.

## Datas de referência

- Sempre confira a data de referência do dado, não a data de publicação da
  página: IPCA/INPC são coletas mensais com divulgação defasada; Selic tem
  metas por reunião do Copom; PIB tem revisões.
- Ao comparar períodos, deixe explícito se é ano-calendário, 12 meses
  acumulados ou média móvel. Nunca misture bases sem marcar a mistura.

## Unidades e convenções

- Confira unidades antes de comparar: % a.a. vs % no período, R$ nominais vs
  R$ constantes (inflacionados por qual índice), milhões vs bilhões, unidades
  da federação vs regiões.
- Formate para o usuário em padrão brasileiro: vírgula decimal, R$ para
  moeda, separador de milhar com ponto. Dados intermediários (JSON, CSV)
  ficam em formato de máquina.

## Consistência entre fontes

- Quando duas fontes oficiais divergem (ex.: IBGE vs BCB para o mesmo
  agregado), reporte as duas com fonte e data, explique a diferença de
  metodologia se conhecida, e não escolha uma sem sinalizar.
- Séries históricas atualizadas retroativamente: prefira a série mais recente
  da mesma instituição e diga que houve revisão.
