import { Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { LlmClient } from '../ai/llm.client.js';
import type { ApplyMode } from '../common/config.schema.js';
import { ConfigService } from '../common/config.service.js';
import { ConsoleLoggerService } from '../common/logger.js';
import { StorageRepository } from '../storage/storage.repository.js';
import { TelegramScheduleService } from './telegram-schedule.service.js';
import { escapeTelegramHtml } from './telegram.client.js';

const KeywordBucketSchema = z.enum(['positive', 'negative', 'language']);

const ToolCallSchema = z.discriminatedUnion('tool', [
  z.object({
    tool: z.literal('add_keyword'),
    args: z.object({ bucket: KeywordBucketSchema, term: z.string().min(1) }),
  }),
  z.object({
    tool: z.literal('remove_keyword'),
    args: z.object({ bucket: KeywordBucketSchema, term: z.string().min(1) }),
  }),
  z.object({
    tool: z.literal('list_keywords'),
    args: z.object({
      bucket: z.enum(['positive', 'negative', 'language', 'all']).default('all'),
    }),
  }),
  z.object({ tool: z.literal('list_searches'), args: z.object({}).default({}) }),
  z.object({
    tool: z.literal('toggle_search'),
    args: z.object({ searchId: z.string().min(1), enabled: z.boolean() }),
  }),
  z.object({ tool: z.literal('get_schedule'), args: z.object({}).default({}) }),
  z.object({
    tool: z.literal('set_schedule'),
    args: z.object({
      mode: z.enum(['interval', 'daily_times']),
      intervalMinutes: z.number().int().min(10).max(1440).optional(),
      dailyTimes: z
        .array(z.string().regex(/^([01]\d|2[0-3]):([0-5]\d)$/))
        .optional(),
    }),
  }),
  z.object({
    tool: z.literal('trigger_run'),
    args: z
      .object({ mode: z.enum(['dry-run', 'fill-and-pause', 'auto-submit']).optional() })
      .default({}),
  }),
  z.object({ tool: z.literal('stop_run'), args: z.object({}).default({}) }),
  z.object({
    tool: z.literal('apply_url'),
    args: z.object({
      url: z.string().url(),
      mode: z.enum(['fill-and-pause', 'auto-submit']).optional(),
    }),
  }),
  z.object({
    tool: z.literal('open_login'),
    args: z.object({
      portal: z.enum(['computrabajo', 'bumeran', 'all']).default('all'),
    }),
  }),
  z.object({ tool: z.literal('get_stats'), args: z.object({}).default({}) }),
]);

const AgentDecisionSchema = z.object({
  toolCalls: z.array(ToolCallSchema).default([]),
  reply: z.string().min(1),
});

export interface AgentTurnResult {
  replyHtml: string;
  requestedRun: { triggered: boolean; mode?: ApplyMode };
  requestedStop: boolean;
  requestedApply: { url: string; mode?: ApplyMode } | null;
  requestedLogin: { portal: 'computrabajo' | 'bumeran' | 'all' } | null;
}

/**
 * Agente conversacional de Telegram basado en Tool Calling con IA.
 * Permite gestionar filtros, búsquedas de Computrabajo/Bumeran, horarios y postulaciones en lenguaje natural.
 */
@Injectable()
export class TelegramAgentService {
  constructor(
    @Inject(LlmClient) private readonly llm: LlmClient,
    @Inject(ConfigService) private readonly config: ConfigService,
    @Inject(StorageRepository) private readonly storage: StorageRepository,
    @Inject(TelegramScheduleService) private readonly schedule: TelegramScheduleService,
    @Inject(ConsoleLoggerService) private readonly logger: ConsoleLoggerService,
  ) {}

  /**
   * Procesa un mensaje en lenguaje natural del usuario, solicita al LLM las herramientas (toolCalls)
   * necesarias, las ejecuta de forma determinística y construye la respuesta HTML final para Telegram.
   */
  async handleUserMessage(
    userMessage: string,
    runtimeStatus: { isRunning: boolean; currentSearchName?: string | null } = { isRunning: false },
  ): Promise<AgentTurnResult> {
    const searches = this.config.loadSearches();
    const currentSchedule = this.schedule.describeSchedule();
    const localTime = new Date().toLocaleTimeString('es-AR', { hour12: false });

    const systemPrompt = [
      'Eres Cazador de Chambas, el agente buscador de empleos en Computrabajo y Bumeran. Si te preguntan quién sos, presentate como Cazador de Chambas, el agente buscador de empleos en Computrabajo y Bumeran. Hablás en español claro, directo y profesional (evitá muletillas exageradas como "Che").',
      'Tenés acceso a herramientas (toolCalls) para gestionar las búsquedas laborales.',
      'Herramientas disponibles:',
      '1. add_keyword: { "bucket": "positive"|"negative"|"language", "term": "..." } — suma una palabra/frase al filtro.',
      '2. remove_keyword: { "bucket": "positive"|"negative"|"language", "term": "..." } — quita una palabra/frase del filtro.',
      '3. list_keywords: { "bucket": "positive"|"negative"|"language"|"all" } — lista las palabras configuradas.',
      '4. list_searches: {} — lista las búsquedas de Computrabajo y Bumeran configuradas.',
      '5. toggle_search: { "searchId": "...", "enabled": true|false } — activa o desactiva una búsqueda por ID.',
      '6. get_schedule: {} — consulta el horario/intervalo programado actual.',
      '7. set_schedule: { "mode": "daily_times"|"interval", "dailyTimes": ["09:00","18:00"], "intervalMinutes": 360 } — programa horarios fijos diarios (formato HH:MM 24h) o intervalo en minutos.',
      '8. trigger_run: { "mode": "dry-run"|"fill-and-pause"|"auto-submit" (opcional) } — fuerza el inicio inmediato de una búsqueda no programada.',
      '9. stop_run: {} — detiene la búsqueda actualmente en curso sin apagar el agente.',
      '10. apply_url: { "url": "https://...", "mode": "auto-submit"|"fill-and-pause" (opcional — OMITILO salvo que el usuario pida explícitamente pausar antes de enviar) } — postula directamente a un enlace de Computrabajo o Bumeran.',
      '11. open_login: { "portal": "computrabajo"|"bumeran"|"all" } — abre la web del portal en Chrome/noVNC para que el usuario inicie sesión manualmente y quede guardada la cookie.',
      '12. get_stats: {} — consulta estadísticas de ofertas y postulaciones de hoy.',
      '',
      'REGLAS:',
      '- Si preguntan si estás buscando ahora, respondé usando exactamente el "Estado actual en vivo".',
      '- Cuando uses apply_url, NUNCA digas "ya me postulé": decí que estás abriendo la oferta para iniciar la postulación y que avisás apenas termine.',
      '- Nunca inventes listas ni estadísticas en "reply": cuando uses list_keywords, list_searches, get_schedule o get_stats, el sistema adjuntará los datos reales debajo, así que redactá "reply" como un encabezado breve en presente (ej. "Acá tenés las búsquedas configuradas:"), nunca como "te consulto y te digo".',
      '- Respondé ÚNICAMENTE con un JSON válido:',
      '{ "toolCalls": [ { "tool": "...", "args": { ... } } ], "reply": "Respuesta corta y natural al usuario" }',
    ].join('\n');

    const liveStatusText = runtimeStatus.isRunning
      ? `BUSCANDO AHORA${runtimeStatus.currentSearchName ? ` (en "${runtimeStatus.currentSearchName}")` : ''}`
      : 'EN REPOSO (esperando próxima búsqueda programada o comando "iniciar")';

    const userPrompt = [
      `Estado actual en vivo: ${liveStatusText}`,
      `Hora local actual: ${localTime}`,
      `Programación actual: ${currentSchedule}`,
      `IDs de búsquedas disponibles: ${searches.map((entry) => `${entry.id} [${entry.portal}] (${entry.enabled ? 'activa' : 'inactiva'})`).join(', ')}`,
      '',
      `Mensaje del usuario: "${userMessage}"`,
    ].join('\n');

    const decision = await this.llm.completeJson(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      AgentDecisionSchema,
      { temperature: 0.1 },
    );

    const executionOutputs: string[] = [];
    const requestedRun: { triggered: boolean; mode?: ApplyMode } = { triggered: false };
    let requestedStop = false;
    let requestedApply: { url: string; mode?: ApplyMode } | null = null;
    let requestedLogin: { portal: 'computrabajo' | 'bumeran' | 'all' } | null = null;

    for (const call of decision.toolCalls) {
      this.logger.info('TelegramAgent', `Ejecutando tool: ${call.tool}`);

      switch (call.tool) {
        case 'add_keyword': {
          const keywords = this.config.loadKeywords();
          const term = call.args.term.trim().toLowerCase();
          if (keywords[call.args.bucket].includes(term)) {
            executionOutputs.push(
              `⚠️ <code>${escapeTelegramHtml(term)}</code> ya estaba en <b>${call.args.bucket}</b>.`,
            );
          } else {
            keywords[call.args.bucket].push(term);
            this.config.saveKeywords(keywords);
            executionOutputs.push(
              `➕ Agregada <code>${escapeTelegramHtml(term)}</code> a <b>${call.args.bucket}</b> (total: ${keywords[call.args.bucket].length}).`,
            );
          }
          break;
        }

        case 'remove_keyword': {
          const keywords = this.config.loadKeywords();
          const term = call.args.term.trim().toLowerCase();
          const before = keywords[call.args.bucket].length;
          keywords[call.args.bucket] = keywords[call.args.bucket].filter((item) => item !== term);
          if (keywords[call.args.bucket].length === before) {
            executionOutputs.push(
              `⚠️ <code>${escapeTelegramHtml(term)}</code> no estaba en <b>${call.args.bucket}</b>.`,
            );
          } else {
            this.config.saveKeywords(keywords);
            executionOutputs.push(
              `➖ Quitada <code>${escapeTelegramHtml(term)}</code> de <b>${call.args.bucket}</b> (total: ${keywords[call.args.bucket].length}).`,
            );
          }
          break;
        }

        case 'list_keywords': {
          const keywords = this.config.loadKeywords();
          const buckets: Array<'positive' | 'negative' | 'language'> =
            call.args.bucket === 'all' ? ['positive', 'negative', 'language'] : [call.args.bucket];
          for (const bucket of buckets) {
            const label =
              bucket === 'positive'
                ? '✅ Positivas'
                : bucket === 'negative'
                  ? '🚫 Negativas'
                  : '🌐 Idioma';
            executionOutputs.push(
              `<b>${label} (${keywords[bucket].length}):</b>\n${escapeTelegramHtml(keywords[bucket].join(', '))}`,
            );
          }
          break;
        }

        case 'list_searches': {
          const currentSearches = this.config.loadSearches();
          const lines = currentSearches.map(
            (entry) =>
              `${entry.enabled ? '🟢' : '⚪'} <code>${escapeTelegramHtml(entry.id)}</code> [${entry.portal}] — ${escapeTelegramHtml(entry.name)} (máx ${entry.maxPages} págs)`,
          );
          executionOutputs.push(
            `🔍 <b>Búsquedas configuradas (${currentSearches.length}):</b>\n${lines.join('\n')}\n\n⏰ <b>Horario:</b> ${escapeTelegramHtml(this.schedule.describeSchedule())}`,
          );
          break;
        }

        case 'toggle_search': {
          const currentSearches = this.config.loadSearches();
          const target = currentSearches.find((entry) => entry.id === call.args.searchId);
          if (!target) {
            executionOutputs.push(
              `⚠️ No encontré la búsqueda <code>${escapeTelegramHtml(call.args.searchId)}</code>.`,
            );
          } else {
            target.enabled = call.args.enabled;
            this.config.saveSearches(currentSearches);
            executionOutputs.push(
              `${call.args.enabled ? '🟢 Activada' : '⚪ Desactivada'}: <code>${escapeTelegramHtml(target.id)}</code>`,
            );
          }
          break;
        }

        case 'get_schedule': {
          executionOutputs.push(
            `⏰ <b>Programación actual:</b> ${escapeTelegramHtml(this.schedule.describeSchedule())}`,
          );
          break;
        }

        case 'set_schedule': {
          const prev = this.schedule.getSchedule();
          const saved = this.schedule.saveSchedule({
            mode: call.args.mode,
            intervalMinutes: call.args.intervalMinutes ?? prev.intervalMinutes,
            dailyTimes: call.args.dailyTimes ?? prev.dailyTimes,
          });
          executionOutputs.push(
            `⏰ <b>Programación actualizada:</b> ${escapeTelegramHtml(
              saved.mode === 'daily_times'
                ? `Horarios fijos diarios: ${saved.dailyTimes.join(', ')}`
                : `Cada ${saved.intervalMinutes} minutos`,
            )}`,
          );
          break;
        }

        case 'trigger_run': {
          requestedRun.triggered = true;
          requestedRun.mode = call.args.mode;
          break;
        }

        case 'stop_run': {
          requestedStop = true;
          executionOutputs.push('🛑 <b>Solicitud de detención enviada.</b>');
          break;
        }

        case 'apply_url': {
          requestedApply = { url: call.args.url, mode: call.args.mode };
          executionOutputs.push(
            `📝 <b>Iniciando postulación en:</b>\n<code>${escapeTelegramHtml(call.args.url)}</code>`,
          );
          break;
        }

        case 'open_login': {
          requestedLogin = { portal: call.args.portal };
          const label =
            call.args.portal === 'all'
              ? 'Computrabajo y Bumeran'
              : call.args.portal === 'computrabajo'
                ? 'Computrabajo'
                : 'Bumeran';
          executionOutputs.push(`🔐 <b>Abriendo login de ${label} en Chrome/noVNC...</b>`);
          break;
        }

        case 'get_stats': {
          const stats = this.storage.getStats();
          const statusLines = Object.entries(stats.jobsByStatus)
            .map(([status, count]) => `• ${status}: ${count}`)
            .join('\n');
          const portalLines = Object.entries(stats.jobsByPortal)
            .map(([portal, count]) => `• ${portal}: ${count}`)
            .join('\n');
          executionOutputs.push(
            `📊 <b>Estadísticas:</b>\nPostulaciones hoy: <b>${stats.appliedToday}/${this.config.env.MAX_APPLICATIONS_PER_DAY}</b>\n\n<b>Por portal:</b>\n${portalLines || 'Sin datos aún.'}\n\n<b>Por estado:</b>\n${statusLines || 'Sin ofertas registradas aún.'}`,
          );
          break;
        }
      }
    }

    const parts = [escapeTelegramHtml(decision.reply)];
    if (executionOutputs.length > 0) {
      parts.push(executionOutputs.join('\n\n'));
    }

    return {
      replyHtml: parts.join('\n\n'),
      requestedRun,
      requestedStop,
      requestedApply,
      requestedLogin,
    };
  }
}
