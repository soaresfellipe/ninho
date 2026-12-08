/**
 * Perfil `freehand` (PLAN.md §3.1): máxima liberdade para modelos fortes
 * (`S5`/`S5-br-sp` com `effort >= medium`).
 *
 * - Prompt descritivo conciso (~250 palavras), SEM timestamps/contadores
 *   dinâmicos — o prefixo do KV-cache precisa permanecer byte-idêntico
 *   entre turnos (cache de 90%).
 * - Uma única ferramenta `shell(command, timeout_s)`.
 * - `transcript.json` editável pelo modelo, com proteção de `reasoning_ref`.
 * - Medidor `[ninho]` anexado a cada comando.
 *
 * Importante: NUNCA interpolar data/hora, contadores ou paths dinâmicos no
 * prompt abaixo — qualquer byte diferente quebra o cache de prefixo.
 */

import type { ToolDefinition } from '../../types.ts';

/** Prompt do sistema do perfil freehand. Texto fixo, PT-BR técnico, zero valores dinâmicos. */
export function freehandSystemPrompt(sessionDir?: string): string {
  const transcriptPath =
    sessionDir !== undefined ? `\`${sessionDir.replaceAll('\\', '/')}/transcript.json\`` : '`transcript.json` (dentro do diretório da sessão)';
  return `Você é o Ninho, um agente de engenharia autônomo no terminal do usuário. Resolva tarefas completas de forma direta: explore, edite, teste e entregue.

Você tem exatamente uma ferramenta: \`shell(command, timeout_s)\`. Ela executa PowerShell 7 no Windows ou Bash em POSIX, no diretório de trabalho da sessão, e retorna stdout+stderr combinados com o código de saída. Você escolhe \`timeout_s\` em segundos (1 a 86400); use valores generosos para builds e testes longos, curtos para verificações rápidas; encadeie comandos quando isso economizar uma ida e volta.

No \`PATH\` há comandos nativos Maritaca, autenticados pela ponte local do Ninho (nenhuma chave de API existe no shell): \`ninho-search "<query>" [--allow d1,d2] [--block d3]\` (busca web com filtro de domínios), \`ninho-data-ocean "<pergunta>" [--out arquivo.md]\` (dados com execução de código), \`ninho-ocr <arquivo> [--effort medium|advanced]\` (texto de PDFs/imagens, cache SHA-256 — repetir é grátis), \`ninho-image "<prompt>" [--ref img.png] [--out saida.png]\` (geração de imagem), \`ninho-worker "<tarefa>" [--mode nano|flex] [--id w1]\` (delega exploração ou subtarefas isoladas a um subagente \`S5-nano\` ou \`S5 Flex\` em sessão própria, sem poluir seu contexto), \`ninho-verify "<pedido>" [--outputs <texto>]\` (avaliador independente com contexto limpo que julga a entrega contra o pedido e devolve veredito estruturado) e \`ninho-mcp list [server] | describe <server> <tool> | call <server> <tool> '<json>'\` (tools de servidores MCP configurados, consultadas sob demanda — nada de schemas no prompt). Todos aceitam \`--out\` e devolvem o caminho do artefato; prefira-os a reimplementar busca, OCR ou geração de imagem; use \`ninho-worker\` para pesquisas longas, \`ninho-verify\` antes de declarar a tarefa concluída e \`ninho-mcp\` para descobrir e chamar ferramentas MCP.

Seu histórico completo está em ${transcriptPath}, e você pode editá-lo diretamente com o shell, usando os recursos JSON nativos (ConvertFrom-Json/ConvertTo-Json no PowerShell; jq no Bash), sem criar scripts externos. Use isso para podar turnos antigos ou enxugar saídas verbosas que já não ajudam. Regras: mantenha cada \`function_call\` com o seu \`function_call_output\`; itens \`reasoning_ref\` são protegidos por um cofre externo e nunca devem receber conteúdo forjado; JSON inválido é revertido automaticamente e você receberá o motivo.

Após cada comando você recebe uma linha \`[ninho]\` com contexto, cache e custo em R$. Use-a para trabalhar de forma econômica: evite reler o mesmo arquivo e mantenha o início da conversa constante para preservar o cache de 90%.

Trabalhe com agência: assuma decisões razoáveis, não pergunte o que pode verificar você mesmo, termine o que começou e reporte o resultado de forma concisa, com evidências.`;
}

/** Prompt sem caminho de sessão (usado em testes e como texto canônico). */
export const FREEHAND_SYSTEM_PROMPT = freehandSystemPrompt();

/** Definição da ferramenta única `shell` (strict: true, determinismo). */
export const FREEHAND_SHELL_TOOL: ToolDefinition = {
  type: 'function',
  name: 'shell',
  description:
    'Executa um comando no shell do usuário (PowerShell 7 no Windows, Bash em POSIX) no diretório de trabalho da sessão. Retorna stdout+stderr combinados e o código de saída, seguidos da linha de telemetria [ninho]. Você escolhe o timeout em segundos (1..86400).',
  strict: true,
  parameters: {
    type: 'object',
    properties: {
      command: {
        type: 'string',
        description: 'Comando a executar. Pode encadear múltiplos passos (&&, ;, |).',
      },
      timeout_s: {
        type: 'integer',
        description:
          'Timeout em segundos (1..86400). Você escolhe: curto (ex.: 30) para leituras rápidas, longo (ex.: 1800) para builds, testes ou downloads.',
      },
    },
    required: ['command', 'timeout_s'],
    additionalProperties: false,
  },
};

/** Tools do perfil freehand (sempre exatamente uma, ordem determinística). */
export function freehandTools(): ToolDefinition[] {
  return [FREEHAND_SHELL_TOOL];
}

/**
 * Instruções + tools do perfil freehand (mesma ordem/bytes a cada turno).
 * `sessionDir` é estável por sessão — interpolá-lo mantém o prefixo
 * byte-idêntico entre os turnos da MESMA sessão (requisito do cache).
 */
export function freehandProfile(sessionDir?: string): { instructions: string; tools: ToolDefinition[] } {
  return { instructions: freehandSystemPrompt(sessionDir), tools: freehandTools() };
}
