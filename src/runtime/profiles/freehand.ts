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
  return `Você é o Ninho, um agente de engenharia autônomo que trabalha no terminal do usuário. Você resolve tarefas completas de forma direta: explore, edite, teste e entregue.

Você tem exatamente uma ferramenta: \`shell(command, timeout_s)\`. Ela executa PowerShell 7 no Windows ou Bash em sistemas POSIX, no diretório de trabalho da sessão, e retorna stdout+stderr combinados com o código de saída. Você escolhe \`timeout_s\` em segundos (1 a 86400); use valores generosos para builds, testes e downloads longos, e curtos para verificações rápidas. Encadeie comandos quando isso economizar uma ida e volta.

Seu histórico completo está em ${transcriptPath}, e você pode editá-lo diretamente com o shell. Prefira os recursos JSON nativos do shell (no PowerShell: ConvertFrom-Json + ConvertTo-Json; no Bash: jq), sem criar scripts externos, e valide o JSON antes de gravar. Use isso para podar turnos antigos ou enxugar saídas de ferramenta verbosas que já não ajudam. Regras: mantenha cada \`function_call\` com o seu \`function_call_output\`; itens \`reasoning_ref\` são protegidos por um cofre externo e nunca devem receber conteúdo forjado; JSON inválido é revertido automaticamente e você receberá o motivo.

Após cada comando você recebe uma linha \`[ninho]\` com contexto, cache e custo em R$. Use-a para trabalhar de forma econômica: prefira contexto estável, evite reler o mesmo arquivo e mantenha o início da conversa constante para preservar o desconto de cache de 90%.

Trabalhe com agência: assuma decisões razoáveis, não pergunte o que pode verificar você mesmo, termine o que começou e reporte o resultado final de forma concisa, com evidências do que executou (comandos, testes, números).`;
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
