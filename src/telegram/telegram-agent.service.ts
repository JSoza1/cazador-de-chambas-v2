import { Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { LlmClient } from '../ai/llm.client.js';
import { type ApplyMode, type PortalId, PortalIdSchema } from '../common/config.schema.js';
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
  z.object({ tool: z.literal('list_portals'), args: z.object({}).default({}) }),
  z.object({
    tool: z.literal('toggle_portal'),
    args: z.object({ portal: PortalIdSchema, enabled: z.boolean() }),
  }),
  z.object({
    tool: z.literal('reset_portal_jobs'),
    args: z.object({ portal: PortalIdSchema }),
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
      portal: z.enum(['computrabajo', 'bumeran', 'indeed', 'all']).default('all'),
    }),
  }),
  z.object({ tool: z.literal('get_stats'), args: z.object({}).default({}) }),
  z.object({ tool: z.literal('list_memory'), args: z.object({}).default({}) }),
  z.object({
    tool: z.literal('set_memory'),
    args: z.object({ key: z.string().min(2), value: z.string().min(1) }),
  }),
  z.object({
    tool: z.literal('delete_memory'),
    args: z.object({ key: z.string().min(2) }),
  }),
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
  requestedLogin: { portal: PortalId | 'all' } | null;
}

/**
 * Agente conversacional de Telegram basado en Tool Calling con IA.
 * Permite gestionar filtros, búsquedas de Computrabajo/Bumeran/Indeed, horarios y postulaciones en lenguaje natural.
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
      'Eres Cazador de Chambas, el agente buscador de empleos en Computrabajo, Bumeran e Indeed. Si te preguntan quién sos, presentate como Cazador de Chambas, el agente buscador de empleos en Computrabajo, Bumeran e Indeed. Hablás en español claro, directo y profesional (evitá muletillas exageradas como "Che").',
      'Tenés acceso a herramientas (toolCalls) para gestionar las búsquedas laborales.',
      'Herramientas disponibles:',
      '1. add_keyword: { "bucket": "positive"|"negative"|"language", "term": "..." } — suma una palabra/frase al filtro.',
      '2. remove_keyword: { "bucket": "positive"|"negative"|"language", "term": "..." } — quita una palabra/frase del filtro.',
      '3. list_keywords: { "bucket": "positive"|"negative"|"language"|"all" } — lista las palabras configuradas.',
      '4. list_searches: {} — lista las búsquedas de Computrabajo, Bumeran e Indeed configuradas.',
      '5. toggle_search: { "searchId": "...", "enabled": true|false } — activa o desactiva una búsqueda puntual por ID.',
      '6. list_portals: {} — lista el estado actual (activo/inactivo) de cada portal (Computrabajo, Bumeran e Indeed). Usala cuando pregunten en qué sitios buscás o qué portales están activos.',
      '7. toggle_portal: { "portal": "computrabajo"|"bumeran"|"indeed", "enabled": true|false } — activa o desactiva TODAS las búsquedas de un portal entero (ej. "no busques en indeed", "volvé a buscar en indeed").',
      '7b. reset_portal_jobs: { "portal": "computrabajo"|"bumeran"|"indeed" } — resetea en SQLite las ofertas marcadas como postuladas/fallidas de un portal para que vuelva a intentar postularlas en el próximo ciclo (ej. "reseteá las postulaciones de indeed").',
      '8. get_schedule: {} — consulta el horario/intervalo programado actual.',
      '9. set_schedule: { "mode": "daily_times"|"interval", "dailyTimes": ["09:00","18:00"], "intervalMinutes": 360 } — programa horarios fijos diarios (formato HH:MM 24h) o intervalo en minutos.',
      '10. trigger_run: { "mode": "dry-run"|"fill-and-pause"|"auto-submit" (opcional) } — fuerza el inicio inmediato de una búsqueda no programada.',
      '11. stop_run: {} — detiene la búsqueda actualmente en curso sin apagar el agente.',
      '12. apply_url: { "url": "https://...", "mode": "auto-submit"|"fill-and-pause" (opcional — OMITILO salvo que el usuario pida explícitamente pausar antes de enviar) } — postula directamente a un enlace de Computrabajo, Bumeran o Indeed.',
      '13. open_login: { "portal": "computrabajo"|"bumeran"|"indeed"|"all" } — abre la web del portal en Chrome/noVNC para que el usuario inicie sesión manualmente y quede guardada la cookie.',
      '14. get_stats: {} — consulta estadísticas de ofertas y postulaciones de hoy.',
      '15. list_memory: {} — lista los datos extra aprendidos del candidato almacenados en memoria persistente.',
      '16. set_memory: { "key": "...", "value": "..." } — guarda o actualiza un dato extra del candidato en memoria persistente (ej. experiencia con herramientas de IA, licencia de conducir, nivel de una herramienta).',
      '17. delete_memory: { "key": "..." } — elimina un dato extra de la memoria persistente.',
      '',
      'REGLAS:',
      '- Si preguntan si estás buscando ahora, respondé usando exactamente el "Estado actual en vivo".',
      '- Si el usuario pregunta sobre algún dato suyo (ej. "cuánta experiencia tengo guardada en herramientas de IA?", "qué datos extra sabés de mí?"), usá la sección "Datos extra en memoria" de abajo y/o list_memory.',
      '- Si el usuario pregunta cómo actualizar su CV, perfil, búsquedas o keywords (en natural, sin usar tools), explicá exactamente cómo funciona tu actualización:',
      '  1. Puede enviarte directamente por este chat de Telegram los archivos adjuntos: cv.md (CV en texto/markdown para la IA), profile.json (datos estructurados, experiencia por tecnología, salarios y reglas), searches.json (URLs de búsqueda), keywords.json (palabras positivas/negativas/idioma) y su CV en .pdf (el nombre del PDF debe coincidir con "cvPdfPath" en profile.json).',
      '  2. Cada adjunto se valida automáticamente (lista blanca, esquema Zod, firma %PDF- y mínimo 50 caracteres en cv.md) y se guarda en caliente en private/ sin necesidad de reiniciar ni hacer deploy.',
      '  3. Al cambiar cv.md o profile.json se recalcula el policyHash, por lo que las ofertas que antes quedaron en rejected_ai o external_fit se vuelven a evaluar automáticamente en el próximo ciclo.',
      '  4. Recordale también actualizar el PDF manualmente en su cuenta de Computrabajo, Bumeran e Indeed si ya tenía uno cargado en esos portales.',
      '  5. Para datos puntuales rápidos (ej. un dato extra para formularios), también puede pedírtelo por texto y vos lo guardás con set_memory.',
      '- Cuando uses apply_url, NUNCA digas "ya me postulé": decí que estás abriendo la oferta para iniciar la postulación y que avisás apenas termine.',
      '- Nunca inventes listas ni estadísticas en "reply": cuando uses list_keywords, list_searches, list_portals, list_memory, get_schedule o get_stats, el sistema adjuntará los datos reales debajo, así que redactá "reply" como un encabezado breve en presente (ej. "Acá tenés los portales configurados:"), nunca como "te consulto y te digo".',
      '- Respondé ÚNICAMENTE con un JSON válido:',
      '{ "toolCalls": [ { "tool": "...", "args": { ... } } ], "reply": "Respuesta corta y natural al usuario" }',
    ].join('\n');

    const liveStatusText = runtimeStatus.isRunning
      ? `BUSCANDO AHORA${runtimeStatus.currentSearchName ? ` (en "${runtimeStatus.currentSearchName}")` : ''}`
      : 'EN REPOSO (esperando próxima búsqueda programada o comando "iniciar")';

    const learnedFacts = this.storage.listCandidateFacts();
    const memorySummary =
      learnedFacts.length > 0
        ? learnedFacts.map((fact) => `• ${fact.factKey}: ${fact.factValue}`).join('\n')
        : 'Sin datos extra guardados aún.';

    const userPrompt = [
      `Estado actual en vivo: ${liveStatusText}`,
      `Hora local actual: ${localTime}`,
      `Programación actual: ${currentSchedule}`,
      `IDs de búsquedas disponibles: ${searches.map((entry) => `${entry.id} [${entry.portal}] (${entry.enabled ? 'activa' : 'inactiva'})`).join(', ')}`,
      '',
      'Datos extra en memoria del candidato:',
      memorySummary,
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
    let requestedLogin: { portal: PortalId | 'all' } | null = null;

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

        case 'list_portals': {
          const currentSearches = this.config.loadSearches();
          const portalLabels: Record<PortalId, string> = {
            computrabajo: 'Computrabajo',
            bumeran: 'Bumeran',
            indeed: 'Indeed',
          };
          const lines = PortalIdSchema.options.map((portalId) => {
            const entries = currentSearches.filter((entry) => entry.portal === portalId);
            const activeCount = entries.filter((entry) => entry.enabled).length;
            const icon = activeCount > 0 ? '🟢' : '🔴';
            const statusText =
              entries.length === 0
                ? 'SIN BÚSQUEDAS'
                : activeCount > 0
                  ? `ACTIVO (${activeCount}/${entries.length} búsquedas)`
                  : `DESACTIVADO (0/${entries.length} búsquedas)`;
            return `${icon} <b>${portalLabels[portalId]}</b> — ${statusText}`;
          });
          executionOutputs.push(`🌐 <b>Portales configurados:</b>\n${lines.join('\n')}`);
          break;
        }

        case 'toggle_portal': {
          const currentSearches = this.config.loadSearches();
          const matching = currentSearches.filter((entry) => entry.portal === call.args.portal);
          const portalLabels: Record<PortalId, string> = {
            computrabajo: 'Computrabajo',
            bumeran: 'Bumeran',
            indeed: 'Indeed',
          };
          const label = portalLabels[call.args.portal];
          if (matching.length === 0) {
            executionOutputs.push(
              `⚠️ No tenés búsquedas configuradas para <b>${label}</b> en <code>private/searches.json</code>.`,
            );
          } else {
            for (const entry of matching) {
              entry.enabled = call.args.enabled;
            }
            this.config.saveSearches(currentSearches);
            executionOutputs.push(
              call.args.enabled
                ? `🟢 <b>${label} activado</b> (${matching.length}/${matching.length} búsquedas activas).`
                : `🔴 <b>${label} desactivado</b> (${matching.length}/${matching.length} búsquedas pausadas).`,
            );
          }
          break;
        }

        case 'reset_portal_jobs': {
          const resetCount = this.storage.resetPortalAppliedJobs(call.args.portal);
          const portalLabels: Record<PortalId, string> = {
            computrabajo: 'Computrabajo',
            bumeran: 'Bumeran',
            indeed: 'Indeed',
          };
          executionOutputs.push(
            `♻️ <b>${portalLabels[call.args.portal]} reseteado:</b> ${resetCount} oferta(s) volvieron a estado pendiente para reintentar en la próxima búsqueda.`,
          );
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
              ? 'Computrabajo, Bumeran e Indeed'
              : call.args.portal === 'computrabajo'
                ? 'Computrabajo'
                : call.args.portal === 'bumeran'
                  ? 'Bumeran'
                  : 'Indeed';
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

        case 'list_memory': {
          const facts = this.storage.listCandidateFacts();
          if (facts.length === 0) {
            executionOutputs.push('🧠 <b>Memoria extra:</b> todavía no hay datos guardados.');
          } else {
            const lines = facts.map(
              (fact) =>
                `• <code>${escapeTelegramHtml(fact.factKey)}</code>: ${escapeTelegramHtml(fact.factValue)}`,
            );
            executionOutputs.push(`🧠 <b>Datos extra en memoria (${facts.length}):</b>\n${lines.join('\n')}`);
          }
          break;
        }

        case 'set_memory': {
          const saved = this.storage.upsertCandidateFact(call.args.key, call.args.value, 'manual');
          executionOutputs.push(
            `🧠 <b>Memoria actualizada:</b>\n<code>${escapeTelegramHtml(saved.factKey)}</code> = ${escapeTelegramHtml(saved.factValue)}`,
          );
          break;
        }

        case 'delete_memory': {
          const deleted = this.storage.deleteCandidateFact(call.args.key);
          executionOutputs.push(
            deleted
              ? `🗑️ <b>Dato eliminado de memoria:</b> <code>${escapeTelegramHtml(call.args.key)}</code>`
              : `⚠️ No encontré <code>${escapeTelegramHtml(call.args.key)}</code> en la memoria.`,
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
