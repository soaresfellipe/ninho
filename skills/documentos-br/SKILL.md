---
name: documentos-br
description: Análise de PDFs, contratos e pareceres longos em PT-BR com ninho-ocr — citações exatas, conferência numérica e conformidade LGPD.
---

# Documentos PT-BR (PDFs, contratos, pareceres)

## Extração com ninho-ocr

- Extraia texto com `ninho-ocr <arquivo> [--effort medium|advanced]`. O cache
  é por SHA-256 do arquivo: reprocessar o mesmo PDF é grátis, então não guarde
  trechos "para não gastar" — releia o cache quando precisar.
- `--effort medium` para digitalizações limpas e texto nativo; `--effort
  advanced` para documentos difíceis (carimbos sobrepostos, múltiplas colunas,
  manuscritos, tabelas complexas). Recorte custoso? Valide primeiro com medium
  em 1–2 páginas representativas antes de subir o esforço do documento todo.
- A API não persiste o texto extraído: o Ninho mantém o cache local em
  `.ninho/cache/ocr/`. Trate o caminho devolvido como fonte de verdade e cite
  a partir dele, nunca da memória da conversa.

## Citações exatas

- Toda afirmação sobre o documento carrega a localização: página, seção e,
  quando houver, número de cláusula/artigo/parágrafo
  (ex.: "(p. 12, §3.2 do contrato)").
- Cite o texto entre aspas exatamente como extraído, inclusive erros de OCR
  quando relevantes à interpretação; sinalize trechos ilegíveis como
  `[ilegível p. X]` em vez de preencher lacunas.
- Não parafraseie cláusulas sem marcar que é paráfrase. Em conflito entre
  citação e paráfrase, a citação vence.

## Conferência de números

- Em documentos financeiros/jurídicos, confira divergências numéricas
  explicitamente: totais vs parcelas, datas de vigência vs datas de assinatura,
  valores por extenso vs algarismos, juros/índices citados vs anexos.
- Reporte cada divergência com as duas ocorrências e suas localizações; nunca
  resolva a divergência escolhendo silenciosamente um dos lados.

## LGPD e confidencialidade

- Trate o conteúdo do documento como dado pessoal em potencial: não cole
  trechos com CPF, RG ou dados sensíveis em buscas web ou no Data Ocean.
- Quando o usuário pedir conformidade/soberania, use `--br-sp` (inferência
  100% no Brasil) na operação que processa o documento.
- Resumos entregues ao usuário podem citar; envio para fora da sessão
  (busca, API) não.
