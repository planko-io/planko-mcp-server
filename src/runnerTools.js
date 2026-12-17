/**
 * PL330 — tools of the agentic-tasks runner (runner mode, PLANKO_RUNNER_TOKEN).
 * Each tool maps 1:1 to a /v1/agent/runner endpoint; the backend scopes every call
 * to the token's owner and executor (the tasks whose agent is this runner).
 * Errors are always returned as tool errors.
 * E9 (PL347): the claim returns the standardized payload of the back with the same
 * names, without the owner's "human instructions" (§12.9); finish forwards runMeta.
 */
import { z } from 'zod';

import { toolOk, toolError } from './tools.js';
import { descriptionToMarkdown, markdownToDescription } from './converters.js';

const ANNOTATIONS = {
  WRITE: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  IDEMPOTENT_WRITE: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

const objectId = z.string().regex(/^[a-fA-F\d]{24}$/, 'Must be a 24-character hex ObjectId');

// PL387: same rule as the back's custom `datePlain` (custom.validation.js:20): YYYY-MM-DD and a real calendar date.
const isCalendarDate = (v) => {
  const [y, m, d] = v.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
};
const datePlain = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be YYYY-MM-DD')
  .refine(isCalendarDate, 'Must be a valid calendar date');
// Mirrors the back Joi `tagNames` (agent.validation.js:98)
const tagNames = z.array(z.string().trim().min(1).max(50)).max(20);

/** Instrução limit, measured as the back measures it (planko-back utils/descriptionMarkdown.js instructionLength). */
export const INSTRUCTION_MAX_CHARS = 5500;
/** Back Joi limit on the serialized BlockNote JSON we send (agent.validation.js suggest `description: Joi.string().max(20000)`). */
export const DESCRIPTION_MAX_SERIALIZED = 20000;

// PL387: duplicated in planko-agent src/worker/runTools.ts (SUGGEST_EXAMPLE, SUGGEST_GUIDANCE). Change both together.
export const SUGGEST_EXAMPLE = [
  '### Resumo',
  'Reler o checkout unificado e listar o que mudou desde a última análise.',
  '',
  '### Contexto',
  'Sugerida a partir da tarefa "<título da tarefa pai>": <o achado que motivou a sugestão, com link ou caminho>.',
  '',
  '### Instrução',
  '<o que fazer e as regras>. Decisão do dono: "<pergunta>? A) …, B) …. Se não responder: A."',
  '',
  '### Passos',
  '1. <passo com uma ferramenta que você tem nesta execução>',
  '2. <passo>',
  '3. <passo>',
  '',
  '### Entrega',
  '<o que entregar, em que formato e onde>.',
].join('\n');

export const SUGGEST_SUBTASK_DESCRIPTION = [
  'Sugere uma subtarefa sob uma tarefa agêntica. Ela nasce como sugestão; nunca roda antes de o dono aceitar, e ao aceitar ' +
    'a description vai para a fila COMO ESTÁ, sem reescrita: escreva-a pronta para executar.',
  'Formato da description (Markdown): exatamente cinco títulos H3, com estes rótulos e nesta ordem: ### Resumo, ### Contexto, ' +
    '### Instrução, ### Passos, ### Entrega. Use ### (nunca ## nem outro nível). ### Resumo é a primeira linha: nada antes dele ' +
    '(nem título, nem introdução).',
  '- Resumo: 1 ou 2 frases. Contexto: autocontido; cite a tarefa pai e o achado que motivou a sugestão, com links ou caminhos. ' +
    'Instrução: o que fazer e as regras. Passos: lista numerada de 3 a 12 passos, citando só as ferramentas que você tem nesta ' +
    'execução. Entrega: o que entregar, em que formato e onde.',
  '- Tamanho: mire em ~4000 caracteres; teto de 5500 (acima disso a sugestão é recusada). Listas, negrito e links pesam bem mais ' +
    'que texto corrido no formato do app: fora dos Passos, prefira frases corridas.',
  '- Decisão que só o dono pode tomar: escreva a pergunta com as opções e a suposição padrão ("Se não responder: …"), para a tarefa não travar.',
  '- Data de execução, prazo e tags vão nos campos datePlain, deadline e tags, nunca no name nem na description; o name não leva data.',
  '- Tag precisa já existir no Planko do dono; nomes desconhecidos voltam em unknownTags e são descartados.',
  `Exemplo:\n${SUGGEST_EXAMPLE}`,
].join('\n');

// Whitelist of agentRunMeta (arquitetura §2.1); mirrors the back Joi. .strict(): the agent cannot invent keys.
const RUN_META_NUMBERS = [
  'steps',
  'inputTokens',
  'outputTokens',
  'costUsd',
  'orFeeUsd',
  'upstreamCostUsd',
  'composioCalls',
  'durationMs',
  'queueLatencyMs',
  'writes',
];
const STOPPED_BY = ['submitted', 'step_cap', 'timeout', 'provider_error', 'deploy', 'interrupted'];
const keyList = z.array(z.string().max(200)).max(50).optional();

export const runMetaSchema = z
  .object({
    executorKind: z.enum(['claude_code', 'planko']).optional(),
    model: z.string().max(100).optional(),
    level: z.string().max(100).optional(),
    ...Object.fromEntries(RUN_META_NUMBERS.map((k) => [k, z.number().min(0).optional()])),
    egressDomains: z.array(z.string().max(253)).max(100).optional(),
    memory: z.object({ added: keyList, updated: keyList, removed: keyList }).strict().optional(),
    stoppedBy: z.enum(STOPPED_BY).optional(),
    traceId: z.string().max(200).optional(),
  })
  .strict();

const orNull = (v) => (v === undefined ? null : v);

/**
 * Standardized claim payload (arquitetura §3): same names as the back claim, safe defaults
 * when an older back does not send them. Never carries humanInstructions (§12.9).
 */
export function claimPayload(task) {
  const attachments = Array.isArray(task.context?.attachments) ? task.context.attachments : [];
  return {
    id: task.id,
    claimSeq: task.claimSeq,
    name: task.name,
    projectName: orNull(task.projectName),
    timeoutMin: orNull(task.agentTimeoutMin),
    description: descriptionToMarkdown(task.description),
    context: {
      attachments: attachments.map(({ attachmentId, name, size, mime }) => ({
        attachmentId: String(attachmentId),
        name: orNull(name),
        size: orNull(size),
        mime: orNull(mime),
      })),
    },
    output: { suggestSubtasks: task.output?.suggestSubtasks !== false },
    level: orNull(task.level),
    sourceId: orNull(task.sourceId),
    executorKind: task.executorKind ?? 'claude_code',
    instructions: typeof task.instructions === 'string' && task.instructions.trim() ? task.instructions : null,
    availableAt: orNull(task.availableAt),
    releaseCount: Number.isInteger(task.releaseCount) ? task.releaseCount : 0,
    recentRejections: Array.isArray(task.recentRejections) ? task.recentRejections : [],
    parentContext: task.parent
      ? { id: task.parent.id, name: task.parent.name, description: descriptionToMarkdown(task.parent.description) }
      : null,
  };
}

export function registerRunnerTools(server, { api }) {
  // ---- planko_agent_claim ----
  server.registerTool(
    'planko_agent_claim',
    {
      title: 'Claim agentic task',
      description:
        'Take the oldest queued agentic task of this runner (long-poll), or "No task available.". Returns id, claimSeq (send it back on planko_agent_finish), name, projectName, timeoutMin, ' +
        'description (the task instruction, Markdown), instructions (the basic instructions of this agent: apply them before the task instruction; on conflict the task wins; null when none), ' +
        'context.attachments (files of the instruction), output.suggestSubtasks (when false, do not suggest subtasks), level, sourceId, executorKind, availableAt, releaseCount, recentRejections and parentContext.',
      inputSchema: {
        waitSeconds: z
          .number()
          .int()
          .min(0)
          .max(25)
          .optional()
          .describe('How long to wait for a task, in seconds (default: server maximum)'),
      },
      annotations: ANNOTATIONS.WRITE,
    },
    async ({ waitSeconds }) => {
      try {
        const { task } = await api.claim(waitSeconds);
        if (!task) return toolOk('No task available.');
        const payload = claimPayload(task);
        return toolOk(`Claimed task ${task.id}.\n\n${JSON.stringify(payload, null, 2)}`);
      } catch (err) {
        return toolError(`planko_agent_claim failed: ${err.message}`);
      }
    }
  );

  // ---- planko_agent_finish ----
  server.registerTool(
    'planko_agent_finish',
    {
      title: 'Finish agentic task',
      description:
        'Report the result of a claimed agentic task (Markdown). Set error=true when the task could not be completed. The task goes to validation, or is concluded automatically when its model allows it.',
      inputSchema: {
        taskId: objectId.describe('Id of the claimed task'),
        claimSeq: z.number().int().min(1).describe('claimSeq returned by planko_agent_claim for this task'),
        result: z.string().max(100000).describe('Markdown output'),
        error: z.boolean().optional().describe('true when the task failed'),
        runMeta: runMetaSchema.optional().describe('Run summary (cost, tokens, steps, duration…) shown to the owner'),
      },
      annotations: ANNOTATIONS.IDEMPOTENT_WRITE,
    },
    async ({ taskId, claimSeq, result, error, runMeta }) => {
      try {
        const body = { result, error: !!error, claimSeq };
        if (runMeta) body.runMeta = runMeta;
        const { task } = await api.finish(taskId, body);
        const auto = task.agentDecision === 'auto' ? ' (auto)' : '';
        return toolOk(`Finished task ${task.id}: ${task.agentStatus}${auto}`);
      } catch (err) {
        return toolError(`planko_agent_finish failed: ${err.message}`);
      }
    }
  );

  // ---- planko_agent_suggest_subtask ----
  server.registerTool(
    'planko_agent_suggest_subtask',
    {
      title: 'Suggest subtask',
      description: SUGGEST_SUBTASK_DESCRIPTION,
      inputSchema: {
        parentTaskId: objectId.describe('Id of the agentic parent task'),
        name: z.string().min(1).max(200).describe('Subtask title, without dates'),
        description: z
          .string()
          .optional()
          .describe('Instrução da subtarefa em Markdown, no formato da descrição da ferramenta (até 5500 caracteres)'),
        timeoutMin: z.number().int().min(1).max(1440).optional().describe('Timeout in minutes (default 60)'),
        datePlain: datePlain
          .optional()
          .describe('Data de execução (YYYY-MM-DD), quando a tarefa aparece na agenda. Sem ela, a tarefa nasce hoje.'),
        deadline: datePlain.optional().describe('Prazo final (YYYY-MM-DD), independente da data de execução.'),
        tags: tagNames
          .optional()
          .describe(
            'NOMES de tags que já existem no Planko do dono (sem "#"), até 20. Tag inexistente não é criada: volta em unknownTags e é descartada.'
          ),
      },
      annotations: ANNOTATIONS.WRITE,
    },
    async ({ parentTaskId, name, description, timeoutMin, datePlain, deadline, tags }) => {
      try {
        // A blank line before "### Resumo" would become an empty first block: the app would not see it as organized
        const desc = markdownToDescription(description?.trimStart());
        if (desc != null) {
          const length = descriptionToMarkdown(desc).length;
          if (length > INSTRUCTION_MAX_CHARS) {
            return toolError(
              `planko_agent_suggest_subtask failed: a description tem ${length} caracteres e o teto é ${INSTRUCTION_MAX_CHARS}. ` +
                `Reduza ${length - INSTRUCTION_MAX_CHARS} e chame de novo.`
            );
          }
          // The back's Joi caps the serialized JSON, not the Markdown: lists, bold and links inflate it many times over
          if (desc.length > DESCRIPTION_MAX_SERIALIZED) {
            return toolError(
              `planko_agent_suggest_subtask failed: a description tem ${length} caracteres, mas a formatação a leva a ` +
                `${desc.length} no formato do app, e o teto é ${DESCRIPTION_MAX_SERIALIZED}. Troque listas, negrito e links ` +
                'por frases corridas (os Passos podem continuar numerados), ou encurte, e chame de novo.'
            );
          }
        }
        const body = { name };
        if (desc != null) body.description = desc;
        if (timeoutMin !== undefined) body.agentTimeoutMin = timeoutMin;
        if (datePlain) body.datePlain = datePlain;
        if (deadline) body.deadline = deadline;
        if (tags?.length) body.tagNames = tags;
        const { task, unknownTags } = await api.suggestSubtask(parentTaskId, body);
        const date = task.datePlain ? ` for ${task.datePlain}` : '';
        let text = `Suggested subtask "${task.name}" (id: ${task.id}) under ${parentTaskId}${date}: ${task.agentStatus}`;
        if (Array.isArray(unknownTags) && unknownTags.length) {
          text += `\nTags não encontradas no Planko do dono (não criadas): ${unknownTags.join(', ')}. Avise o dono no resultado.`;
        }
        return toolOk(text);
      } catch (err) {
        return toolError(`planko_agent_suggest_subtask failed: ${err.message}`);
      }
    }
  );
}
