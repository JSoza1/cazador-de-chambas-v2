import { Inject, Injectable } from '@nestjs/common';
import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import type { Page } from 'playwright';
import { JobEvaluatorService } from '../ai/job-evaluator.service.js';
import { BrowserService } from '../browser/browser.service.js';
import type { ApplyMode, PortalId } from '../common/config.schema.js';
import { ConfigService } from '../common/config.service.js';
import { AppError, toAppError } from '../common/errors.js';
import { ConsoleLoggerService } from '../common/logger.js';
import { RulesFilterService } from '../filter/rules-filter.service.js';
import { PortalRegistryService } from '../portals/portal-registry.service.js';
import type { JobPortalAdapter } from '../portals/portal.types.js';
import { buildJobKey, RunStats, StorageRepository } from '../storage/storage.repository.js';
import { type NotAppliedJobSummary, TelegramBotService } from '../telegram/telegram-bot.service.js';

export interface RunSummary extends RunStats {
  runId: number;
  mode: ApplyMode;
}

/**
 * Orquestador multi-portal (Computrabajo, Bumeran e Indeed).
 * Coordina el pipeline en cascada:
 *   SQLite dedupe -> Filtro título -> Filtro ubicación/modalidad -> Detalle -> Filtro idioma -> IA -> Postulación.
 * Recicla Chromium entre búsquedas para controlar el uso de RAM en VPS.
 */
@Injectable()
export class OrchestratorService {
  constructor(
    @Inject(ConfigService) private readonly config: ConfigService,
    @Inject(StorageRepository) private readonly storage: StorageRepository,
    @Inject(RulesFilterService) private readonly rules: RulesFilterService,
    @Inject(JobEvaluatorService) private readonly evaluator: JobEvaluatorService,
    @Inject(BrowserService) private readonly browser: BrowserService,
    @Inject(PortalRegistryService) private readonly portals: PortalRegistryService,
    @Inject(ConsoleLoggerService) private readonly logger: ConsoleLoggerService,
    @Inject(TelegramBotService) private readonly telegram: TelegramBotService,
  ) {}

  /**
   * Ejecuta un ciclo completo recorriendo todas las búsquedas activas en private/searches.json.
   */
  async runOnce(modeOverride?: ApplyMode): Promise<RunSummary> {
    const mode = modeOverride ?? this.config.env.APPLY_MODE;
    const candidate = this.config.loadCandidateBundle();
    const searches = this.config.loadSearches().filter((entry) => entry.enabled);

    if (searches.length === 0) {
      throw new AppError('CONFIG_INVALID', 'No hay búsquedas activas en private/searches.json.');
    }

    const runId = this.storage.startRun(mode);
    const stats: RunStats = { cardsSeen: 0, newJobs: 0, aiFitCount: 0, appliedCount: 0 };
    const notApplied: NotAppliedJobSummary[] = [];
    const appliedTodayStart = this.storage.countApplicationsToday();
    const sessionSeenSignatures = new Set<string>();

    this.telegram.setRunActive(true);
    this.telegram.setStopHandler(() => this.browser.close());
    this.logger.info(
      'Run',
      `🚀 Iniciando búsqueda multi-portal | modo=${mode} | modelo=${this.config.env.LLM_MODEL} | postulaciones hoy=${appliedTodayStart}/${this.config.env.MAX_APPLICATIONS_PER_DAY}`,
    );
    await this.telegram.notifyRunStart(runId, mode);
    await this.telegram.pollOnce();

    try {
      let page = await this.browser.open();
      const emptyStreakByPortal = new Map<string, number>();
      const blockedPortals = new Set<string>();
      let softLimitReached = false;

      for (let searchIndex = 0; searchIndex < searches.length; searchIndex++) {
        const search = searches[searchIndex];
        if (!search || softLimitReached || this.telegram.isStopRequested()) {
          break;
        }
        if (blockedPortals.has(search.portal)) {
          this.logger.warn(
            'Guard',
            `Omitiendo "${search.name}" porque ${search.portal} quedó bloqueado en este ciclo.`,
          );
          continue;
        }

        // Reciclar Chromium al cambiar de búsqueda para liberar memoria acumulada
        if (searchIndex > 0) {
          this.logger.info('Browser', '♻️  Reciclando Chromium para liberar memoria RAM...');
          await this.browser.close();
          page = await this.browser.open();
        }

        const adapter = this.portals.getAdapter(search.portal);
        this.telegram.setCurrentSearchName(search.name);
        this.logger.info(
          'Search',
          `🔍 [${adapter.displayName}] === ${search.name} (máx ${search.maxPages} págs) ===`,
        );

        try {
          await adapter.openSearchUrl(page, search.url);
        } catch (navError) {
          const msg = navError instanceof Error ? navError.message : String(navError);
          this.logger.warn(
            'Scraper',
            `⚠️  Error/timeout abriendo búsqueda "${search.name}": ${msg}. Omitiendo búsqueda y continuando...`,
          );
          continue;
        }
        const canContinueSearch = await this.guardPortalAccessForCycle(
          page,
          adapter,
          `${adapter.displayName} — ${search.name}`,
          runId,
          blockedPortals,
        );
        if (!canContinueSearch) {
          await this.browser.close();
          if (searches.slice(searchIndex + 1).some((entry) => !blockedPortals.has(entry.portal))) {
            page = await this.browser.open();
          }
          continue;
        }

        for (let pageNum = 1; pageNum <= search.maxPages; pageNum++) {
          await this.telegram.pollOnce();
          if (this.telegram.isStopRequested()) break;

          // Recargar keywords en cada página para reflejar cambios en vivo desde Telegram
          const keywords = this.config.loadKeywords();
          const languageFilters = keywords.language;

          const canContinuePage = await this.guardPortalAccessForCycle(
            page,
            adapter,
            `${search.id} pág ${pageNum}`,
            runId,
            blockedPortals,
          );
          if (!canContinuePage) {
            await this.browser.close();
            if (searches.slice(searchIndex + 1).some((entry) => !blockedPortals.has(entry.portal))) {
              page = await this.browser.open();
            }
            break;
          }
          this.logger.info('Search', `📄 [${search.id}] Página ${pageNum}/${search.maxPages}...`);

          const cards = await adapter.scrollAndExtractCards(page);
          stats.cardsSeen += cards.length;
          this.logger.info('Search', `🃏 Tarjetas detectadas: ${cards.length}`);

          if (cards.length === 0) {
            const nextStreak = (emptyStreakByPortal.get(search.portal) ?? 0) + 1;
            emptyStreakByPortal.set(search.portal, nextStreak);
            const softBlock = await adapter.detectSoftBlock(page);
            const pageTitle = (await page.title().catch(() => '')).trim();
            if (softBlock) {
              this.logger.warn('Guard', softBlock);
              this.storage.logEvent('warn', softBlock, 'PORTAL_CHALLENGE', runId);
            } else {
              this.logger.warn(
                'Search',
                `0 tarjetas detectadas en esta página (racha vacía ${adapter.displayName}: ${nextStreak}/6) | title="${pageTitle}" | url=${page.url()}`,
              );
            }
            if (nextStreak >= 6) {
              const alert =
                softBlock ??
                `6 páginas seguidas con 0 tarjetas en ${adapter.displayName} (title="${pageTitle}"): omitiendo este portal por el resto del ciclo y continuando con los demás.`;
              this.logger.warn('Guard', alert);
              this.storage.logEvent('warn', alert, 'PORTAL_SELECTOR_EMPTY', runId);
              await this.telegram.notifyInterventionNeeded(adapter.displayName, alert);
              blockedPortals.add(search.portal);
            }
            break;
          }

          emptyStreakByPortal.set(search.portal, 0);

          // Guardar URL de la página actual del listado antes de abrir detalles individuales
          const listPageUrl = page.url();

          for (const card of cards) {
            if (this.telegram.isStopRequested()) break;

            const cardSignature = `${card.portal}|${card.title.toLowerCase()}|${(card.company ?? '').toLowerCase()}`;
            if (sessionSeenSignatures.has(cardSignature)) {
              this.logger.info(
                'Skip',
                `⏭️  Ya revisada en esta búsqueda: "${card.title}" @ ${card.company ?? 'Empresa'}`,
              );
              continue;
            }
            sessionSeenSignatures.add(cardSignature);

            const jobKey = buildJobKey(card.portal, card.portalJobId);
            const existing = this.storage.findJobByKey(jobKey);
            if (existing && this.shouldSkipExistingJob(existing, candidate.policyHash)) {
              this.logger.info(
                'Skip',
                `⏭️  Ya vista (${existing.status}): "${card.title}" @ ${card.company ?? 'Empresa'}`,
              );
              continue;
            }

            // Ubicación y modalidad se evalúan semánticamente con la IA (para interpretar presencial/híbrido en Buenos Aires o CABA vs otras zonas).
            // 1. Abrir detalle y leer descripción
            let detail;
            try {
              detail = await adapter.openJobDetail(page, card);
            } catch (detailError) {
              const msg = detailError instanceof Error ? detailError.message : String(detailError);
              this.logger.warn(
                'Scraper',
                `⚠️  Error/timeout abriendo detalle de "${card.title}" (${card.portalJobId}): ${msg}. Saltando oferta y continuando...`,
              );
              continue;
            }
            if (detail.alreadyApplied) {
              this.logger.info('Skip', `✅ Ya estabas postulado: "${detail.title}"`);
              this.storage.upsertJob({
                portal: detail.portal,
                portalJobId: detail.portalJobId,
                url: detail.url,
                title: detail.title,
                company: detail.company,
                location: detail.location,
                description: detail.description,
                searchId: search.id,
                status: 'applied',
              });
              continue;
            }

            if (detail.description.length < 50) {
              this.logger.warn(
                'Scraper',
                `Descripción vacía o demasiado corta para "${detail.title}" (${detail.portalJobId}). Saltando.`,
              );
              continue;
            }

            // 4. Filtro rápido de idioma (0 tokens)
            const langEval = this.rules.evaluateLanguage(detail.description, languageFilters);
            if (!langEval.accepted) {
              this.logger.info(
                'Filter',
                `🌐 Descartada por idioma ("${langEval.matchedTerm}"): ${detail.title}`,
              );
              const upserted = this.storage.upsertJob({
                portal: detail.portal,
                portalJobId: detail.portalJobId,
                url: detail.url,
                title: detail.title,
                company: detail.company,
                location: detail.location,
                description: detail.description,
                searchId: search.id,
                status: 'rejected_language',
                matchedKeyword: langEval.matchedTerm,
              });
              if (upserted.isNew) stats.newJobs += 1;
              notApplied.push({
                jobKey: upserted.jobKey,
                portal: detail.portal,
                title: detail.title,
                company: detail.company,
                url: detail.url,
                reason: `Idioma excluido ("${langEval.matchedTerm ?? 'otro idioma'}")`,
              });
              continue;
            }

            const upserted = this.storage.upsertJob({
              portal: detail.portal,
              portalJobId: detail.portalJobId,
              url: detail.url,
              title: detail.title,
              company: detail.company,
              location: detail.location,
              description: detail.description,
              searchId: search.id,
              status: 'new',
              matchedKeyword: null,
            });
            if (upserted.isNew) stats.newJobs += 1;

            // 5. Evaluación con IA contra CV + perfil (con caché por policyHash)
            let isFit = false;
            let score = 0;
            let summary = '';
            let dealBreakerTriggered: string | null = null;

            if (existing?.ai_policy_hash === candidate.policyHash && existing.ai_fit !== null) {
              isFit = existing.ai_fit === 1;
              score = existing.ai_score ?? 0;
              summary = existing.ai_summary ?? '';
              this.logger.info(
                'AI',
                `🧠 [CACHÉ · ${isFit ? 'APTA' : 'NO APTA'} ${score}/100] ${detail.title} (${detail.company ?? 'Empresa'})`,
              );
            } else {
              this.logger.info(
                'AI',
                `🧠 Evaluando con IA [${adapter.displayName}]: "${detail.title}" @ ${detail.company ?? 'Empresa'}...`,
              );
              let evalResult;
              try {
                evalResult = await this.evaluator.evaluate(
                  {
                    portal: detail.portal,
                    portalJobId: detail.portalJobId,
                    jobKey: upserted.jobKey,
                    title: detail.title,
                    company: detail.company,
                    location: detail.location,
                    description: detail.description,
                  },
                  candidate,
                );
              } catch (evalError) {
                const appError = toAppError(evalError);
                if (appError.code === 'LLM_AUTH_ERROR') throw appError;
                this.logger.error(
                  'AI',
                  `Falló evaluación de "${detail.title}": ${appError.message}. Continuando...`,
                  appError.code,
                );
                this.storage.logEvent('error', appError.message, appError.code, runId);
                notApplied.push({
                  jobKey: upserted.jobKey,
                  portal: detail.portal,
                  title: detail.title,
                  company: detail.company,
                  url: detail.url,
                  reason: `Error al evaluar con IA: ${appError.message}`,
                });
                continue;
              }

              isFit = evalResult.fit;
              score = evalResult.score;
              summary = evalResult.summary;
              dealBreakerTriggered = evalResult.dealBreakerTriggered ?? null;

              const nextStatus = !isFit
                ? 'rejected_ai'
                : detail.canApply
                  ? 'ai_fit'
                  : 'external_fit';

              this.storage.saveAiEvaluation({
                jobKey: upserted.jobKey,
                fit: isFit,
                score,
                summary,
                reasoningJson: JSON.stringify(evalResult),
                policyHash: candidate.policyHash,
                status: nextStatus,
              });

              if (isFit) {
                this.logger.success(
                  'AI',
                  `✨ [APTA · Puntaje ${score}/100] ${detail.title} @ ${detail.company ?? 'Empresa'} — ${summary}`,
                );
              } else {
                this.logger.info(
                  'AI',
                  `🚫 [NO APTA · Puntaje ${score}/100] ${detail.title} @ ${detail.company ?? 'Empresa'} — ${summary}`,
                );
              }
            }

            if (!isFit) {
              const reasonParts = [`IA ${score}/100`];
              if (dealBreakerTriggered) {
                reasonParts.push(`Deal-breaker: ${dealBreakerTriggered}`);
              }
              if (summary) {
                reasonParts.push(summary);
              }
              notApplied.push({
                jobKey: upserted.jobKey,
                portal: detail.portal,
                title: detail.title,
                company: detail.company,
                url: detail.url,
                reason: reasonParts.join(' — '),
              });
              continue;
            }
            stats.aiFitCount += 1;

            if (!detail.canApply) {
              this.logger.info('Apply', `🔗 Oferta apta sin botón directo: ${detail.url}`);
              notApplied.push({
                jobKey: upserted.jobKey,
                portal: detail.portal,
                title: detail.title,
                company: detail.company,
                url: detail.url,
                reason: `Apta (${score}/100), pero redirige a sitio externo`,
              });
              await this.telegram.notifyJobMatch({
                portal: detail.portal,
                title: detail.title,
                company: detail.company,
                location: detail.location,
                score,
                summary,
                url: detail.url,
                kind: 'external_fit',
              });
              continue;
            }

            if (mode === 'dry-run') {
              this.logger.success('DryRun', `📝 Apta (${score}/100): ${detail.url}`);
              notApplied.push({
                jobKey: upserted.jobKey,
                portal: detail.portal,
                title: detail.title,
                company: detail.company,
                url: detail.url,
                reason: `Apta (${score}/100), no enviada por modo dry-run`,
              });
              await this.telegram.notifyJobMatch({
                portal: detail.portal,
                title: detail.title,
                company: detail.company,
                location: detail.location,
                score,
                summary,
                url: detail.url,
                kind: 'dry-run',
              });
              continue;
            }

            // 6. Verificar topes y postular
            const totalToday = appliedTodayStart + stats.appliedCount;
            if (stats.appliedCount >= this.config.env.MAX_APPLICATIONS_PER_RUN) {
              this.logger.warn(
                'Apply',
                `Límite por búsqueda alcanzado (${this.config.env.MAX_APPLICATIONS_PER_RUN}).`,
              );
              notApplied.push({
                jobKey: upserted.jobKey,
                portal: detail.portal,
                title: detail.title,
                company: detail.company,
                url: detail.url,
                reason: `Apta (${score}/100), límite por búsqueda alcanzado (${this.config.env.MAX_APPLICATIONS_PER_RUN})`,
              });
              softLimitReached = true;
              break;
            }
            if (totalToday >= this.config.env.MAX_APPLICATIONS_PER_DAY) {
              this.logger.warn(
                'Apply',
                `Límite diario alcanzado (${this.config.env.MAX_APPLICATIONS_PER_DAY}).`,
              );
              notApplied.push({
                jobKey: upserted.jobKey,
                portal: detail.portal,
                title: detail.title,
                company: detail.company,
                url: detail.url,
                reason: `Apta (${score}/100), límite diario alcanzado (${this.config.env.MAX_APPLICATIONS_PER_DAY})`,
              });
              softLimitReached = true;
              break;
            }

            const applyResult = await adapter.applyToCurrentJob(
              page,
              {
                portal: detail.portal,
                portalJobId: detail.portalJobId,
                jobKey: upserted.jobKey,
                title: detail.title,
                company: detail.company,
                location: detail.location,
                description: detail.description,
              },
              candidate,
              mode,
              runId,
            );

            if (applyResult.status === 'submitted') {
              stats.appliedCount += 1;
              await this.telegram.notifyApplicationSubmitted({
                portal: detail.portal,
                title: detail.title,
                company: detail.company,
                score,
                url: detail.url,
                stepsCompleted: applyResult.stepsCompleted,
              });
            } else if (applyResult.errorCode === 'PORTAL_CHALLENGE') {
              notApplied.push({
                jobKey: upserted.jobKey,
                portal: detail.portal,
                title: detail.title,
                company: detail.company,
                url: detail.url,
                reason: `CAPTCHA/desafío detectado en ${adapter.displayName} durante la postulación`,
              });
              const challengeMsg = `[${adapter.displayName}] Desafío/CAPTCHA detectado durante la postulación de "${detail.title}". Cierro el navegador y omito ${adapter.displayName} en este ciclo.`;
              this.logger.warn('Guard', challengeMsg);
              this.storage.logEvent('warn', challengeMsg, 'PORTAL_CHALLENGE', runId);
              await this.telegram.notifyInterventionNeeded(adapter.displayName, challengeMsg);
              blockedPortals.add(search.portal);
              await this.browser.close();
              if (searches.slice(searchIndex + 1).some((entry) => !blockedPortals.has(entry.portal))) {
                page = await this.browser.open();
              }
              break;
            } else {
              notApplied.push({
                jobKey: upserted.jobKey,
                portal: detail.portal,
                title: detail.title,
                company: detail.company,
                url: detail.url,
                reason: `Postulación no enviada (${applyResult.status})${applyResult.errorMessage ? `: ${applyResult.errorMessage}` : ''}`,
              });
            }
          }

          if (blockedPortals.has(search.portal) || softLimitReached || this.telegram.isStopRequested()) {
            break;
          }

          // Volver a la página del listado para avanzar a la siguiente página (en Indeed ignoramos cambios de ?vjk= del panel dividido)
          if (pageNum < search.maxPages) {
            if (this.normalizeListUrl(page.url()) !== this.normalizeListUrl(listPageUrl)) {
              await adapter.openSearchUrl(page, listPageUrl);
            }
            const movedNext = await adapter.goToNextPage(page, pageNum);
            if (!movedNext) {
              this.logger.info('Search', '⏹️  Fin de resultados para esta búsqueda.');
              break;
            }
          }
        }
      }

      if (this.telegram.isStopRequested()) {
        this.storage.finishRun(runId, 'cancelled', stats);
        this.logger.warn(
          'Run',
          `🛑 Búsqueda detenida por pedido en Telegram | tarjetas=${stats.cardsSeen} | nuevas=${stats.newJobs} | aptas IA=${stats.aiFitCount} | postuladas=${stats.appliedCount}`,
        );
        await this.telegram.notifyRunFinished(runId, stats, 'detenida manualmente', notApplied);
        return { runId, mode, ...stats };
      }

      this.storage.finishRun(runId, 'completed', stats);
      this.logger.success(
        'Run',
        `🏁 Búsqueda finalizada | tarjetas=${stats.cardsSeen} | nuevas=${stats.newJobs} | aptas IA=${stats.aiFitCount} | postuladas=${stats.appliedCount} | no postuladas=${notApplied.length}`,
      );
      await this.telegram.notifyRunFinished(runId, stats, 'finalizada', notApplied);
      return { runId, mode, ...stats };
    } catch (error) {
      if (this.telegram.isStopRequested()) {
        this.storage.finishRun(runId, 'cancelled', stats);
        this.logger.warn(
          'Run',
          `🛑 Búsqueda detenida inmediatamente por pedido en Telegram | tarjetas=${stats.cardsSeen} | nuevas=${stats.newJobs} | aptas IA=${stats.aiFitCount} | postuladas=${stats.appliedCount}`,
        );
        await this.telegram.notifyRunFinished(runId, stats, 'detenida manualmente', notApplied);
        return { runId, mode, ...stats };
      }

      const appError = toAppError(error);
      const isBrowserClosedByUser =
        /target page, context or browser has been closed|browser has been closed/i.test(
          appError.message,
        );

      if (isBrowserClosedByUser) {
        this.storage.finishRun(runId, 'cancelled', stats);
        this.logger.info(
          'Run',
          `Navegador cerrado manualmente. Búsqueda detenida de forma limpia | tarjetas=${stats.cardsSeen} | nuevas=${stats.newJobs} | aptas IA=${stats.aiFitCount} | postuladas=${stats.appliedCount}`,
        );
        return { runId, mode, ...stats };
      }

      this.storage.finishRun(runId, 'failed', stats, {
        code: appError.code,
        message: appError.message,
      });
      this.storage.logEvent('error', appError.message, appError.code, runId);
      throw appError;
    } finally {
      this.telegram.setStopHandler(null);
      this.telegram.setRunActive(false);
    }
  }

  /**
   * Abre la web de Computrabajo, Bumeran y/o Indeed en Chrome/noVNC para iniciar sesión manualmente
   * y guardar cookies/sesión en el perfil persistente antes de lanzar postulaciones.
   */
  async loginPortal(target: PortalId | 'all'): Promise<void> {
    if (this.config.env.HEADLESS) {
      const msg =
        'No se puede iniciar sesión en modo headless. Activá HEADLESS=false y ENABLE_VNC=true en Dokploy (o usá npm run start:visible en local) y volvé a mandar "login".';
      this.logger.warn('Login', msg);
      await this.telegram.notifyInterventionNeeded('Login', msg);
      return;
    }

    const targets =
      target === 'all' ? this.portals.listAdapters() : [this.portals.getAdapter(target)];

    this.telegram.setRunActive(true);
    this.telegram.setStopHandler(() => this.browser.close());
    try {
      const page = await this.browser.open({ forceVisible: true });

      for (const adapter of targets) {
        this.telegram.setCurrentSearchName(`Login ${adapter.displayName}`);
        this.logger.info('Login', `🔐 Abriendo ${adapter.displayName} (${adapter.loginUrl})...`);
        await page.goto(adapter.loginUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });

        await this.telegram.notifyInterventionNeeded(
          `Login — ${adapter.displayName}`,
          `Abrí ${adapter.loginUrl} en Chrome/noVNC.\n\nIniciá sesión manualmente en tu cuenta y cuando termines respondé "listo" acá para guardar la sesión.`,
        );

        await this.waitForResume(
          `\n🔐 Iniciá sesión en ${adapter.displayName} en Chrome/noVNC y presioná [ENTER] (o respondé "listo" en Telegram)... `,
        );

        this.logger.success('Login', `Sesión guardada para ${adapter.displayName}.`);
        await this.telegram.notifyInterventionNeeded(
          `Login — ${adapter.displayName}`,
          `✅ Sesión de ${adapter.displayName} guardada en el perfil persistente.`,
        );
      }
    } finally {
      this.telegram.setStopHandler(null);
      this.telegram.setRunActive(false);
    }
  }

  /**
   * Postula directamente a una URL puntual de Computrabajo o Bumeran ignorando filtros locales e IA.
   */
  async applyByUrl(rawUrl: string, mode: ApplyMode = 'fill-and-pause'): Promise<void> {
    const adapter = this.portals.resolveAdapterFromUrl(rawUrl);
    const candidate = this.config.loadCandidateBundle();

    this.telegram.setRunActive(true);
    this.telegram.setStopHandler(() => this.browser.close());
    try {
      const page = await this.browser.open();
      this.logger.info('ApplyUrl', `🔗 [${adapter.displayName}] Abriendo oferta puntual: ${rawUrl}`);
      const detail = await adapter.openDirectJobUrl(page, rawUrl);

      if (!detail) {
        throw new AppError(
          'CONFIG_INVALID',
          `No se pudo extraer un ID de oferta válido desde: ${rawUrl}`,
        );
      }

      await this.ensureAuthenticatedOrPause(page, adapter, `ApplyUrl (${adapter.displayName})`);
      this.logger.info(
        'ApplyUrl',
        `📌 "${detail.title}" @ ${detail.company ?? 'Empresa'} (${detail.portal}:${detail.portalJobId})`,
      );

      const upserted = this.storage.upsertJob({
        portal: detail.portal,
        portalJobId: detail.portalJobId,
        url: detail.url,
        title: detail.title,
        company: detail.company,
        location: detail.location,
        description: detail.description,
        status: 'ai_fit',
      });

      const result = await adapter.applyToCurrentJob(
        page,
        {
          portal: detail.portal,
          portalJobId: detail.portalJobId,
          jobKey: upserted.jobKey,
          title: detail.title,
          company: detail.company,
          location: detail.location,
          description: detail.description,
        },
        candidate,
        mode,
        null,
      );

      if (result.status === 'submitted') {
        await this.telegram.notifyApplicationSubmitted({
          portal: detail.portal,
          title: detail.title,
          company: detail.company,
          score: 100,
          url: detail.url,
          stepsCompleted: result.stepsCompleted,
        });
      } else if (result.status === 'already_applied') {
        await this.telegram.notifyInterventionNeeded(
          `ApplyUrl — ${detail.title}`,
          'Ya estabas postulado a esta oferta.',
        );
      } else if (result.status !== 'cancelled') {
        await this.telegram.notifyInterventionNeeded(
          `ApplyUrl — ${detail.title}`,
          result.errorMessage ?? `La postulación finalizó en estado "${result.status}".`,
        );
      }

      this.logger.info(
        'ApplyUrl',
        `🏁 Resultado para ${upserted.jobKey}: status=${result.status} | pasos=${result.stepsCompleted}`,
      );
    } finally {
      this.telegram.setStopHandler(null);
      this.telegram.setRunActive(false);
    }
  }

  /** Normaliza la URL del listado (ignora el parámetro `vjk` del panel dividido de Indeed para evitar recargas innecesarias). */
  private normalizeListUrl(rawUrl: string): string {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.hostname.toLowerCase().includes('indeed.')) {
        parsed.searchParams.delete('vjk');
      }
      return parsed.toString();
    } catch {
      return rawUrl;
    }
  }

  /** Determina si una oferta ya guardada en SQLite debe omitirse para evitar clics y tokens repetidos. */
  private shouldSkipExistingJob(
    existing: { status: string; reviewed_by: string; ai_policy_hash: string | null },
    policyHash: string,
  ): boolean {
    if (existing.status === 'applied' || existing.reviewed_by === 'human') return true;
    if (existing.status === 'rejected_language') {
      return true;
    }
    return (
      existing.ai_policy_hash === policyHash &&
      (existing.status === 'rejected_ai' || existing.status === 'external_fit')
    );
  }

  /**
   * Indica si el usuario puede ver e interactuar con Chromium en este entorno
   * (consola local visible con TTY o contenedor Docker con `ENABLE_VNC=true`).
   */
  private hasInteractiveViewer(): boolean {
    if (this.config.env.HEADLESS) return false;
    return process.stdin.isTTY || process.env.ENABLE_VNC === 'true';
  }

  /**
   * Verifica sesión/CAPTCHA durante un ciclo multi-portal:
   * - Si no hay visor activo (modo desatendido en VPS con ENABLE_VNC=false), no frena todo el ciclo:
   *   marca el portal como omitido por este ciclo, avisa por Telegram y permite cerrar Chromium y seguir con los demás portales.
   */
  private async guardPortalAccessForCycle(
    page: Page,
    adapter: JobPortalAdapter,
    contextLabel: string,
    runId: number,
    blockedPortals: Set<string>,
  ): Promise<boolean> {
    const authState = await adapter.checkAuthState(page);
    if (authState === 'authenticated') return true;

    if (!this.hasInteractiveViewer()) {
      const reason =
        authState === 'challenge'
          ? `[${contextLabel}] ${adapter.displayName} mostró verificación humana/CAPTCHA sin visor activo. Cierro el navegador y omito ${adapter.displayName} en este ciclo para seguir con el resto.`
          : `[${contextLabel}] ${adapter.displayName} requiere iniciar sesión y no hay visor activo. Omito ${adapter.displayName} en este ciclo.`;
      this.logger.warn('Guard', reason);
      this.storage.logEvent(
        'warn',
        reason,
        authState === 'challenge' ? 'PORTAL_CHALLENGE' : 'PORTAL_AUTH_REQUIRED',
        runId,
      );
      await this.telegram.notifyInterventionNeeded(adapter.displayName, reason);
      blockedPortals.add(adapter.portal);
      return false;
    }

    await this.ensureAuthenticatedOrPause(page, adapter, contextLabel);
    return true;
  }

  /** Verifica sesión y ausencia de CAPTCHA en el portal actual; pausa en modo visible/noVNC o aborta limpio en headless. */
  private async ensureAuthenticatedOrPause(
    page: Page,
    adapter: JobPortalAdapter,
    contextLabel: string,
  ): Promise<void> {
    let authState = await adapter.checkAuthState(page);
    if (authState === 'authenticated') return;

    if (this.config.env.HEADLESS) {
      throw new AppError(
        authState === 'challenge' ? 'PORTAL_CHALLENGE' : 'PORTAL_AUTH_REQUIRED',
        `[${contextLabel}] Sesión de ${adapter.displayName} requerida o desafío/CAPTCHA detectado en modo headless.`,
      );
    }

    if (authState === 'auth_required') {
      await page.goto(adapter.loginUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
    }

    const warningMessage =
      authState === 'challenge'
        ? `[${contextLabel}] ${adapter.displayName} pidió resolver un desafío/CAPTCHA en Chrome.`
        : `[${contextLabel}] Sesión de ${adapter.displayName} requerida. Iniciá sesión en Chrome (o vía noVNC).`;

    this.logger.warn('Guard', warningMessage);
    await this.telegram.notifyInterventionNeeded(
      contextLabel,
      `${warningMessage}\n\nCuando termines en Chrome/noVNC, respondé "listo" o "continuar" acá para reanudar.`,
    );

    await this.waitForResume(
      `\n🛡️  Resolvé el login/CAPTCHA de ${adapter.displayName} en Chrome (o noVNC) y presioná [ENTER] — o respondé "listo" en Telegram — para reanudar... `,
    );

    authState = await adapter.checkAuthState(page);
    if (authState !== 'authenticated') {
      throw new AppError(
        authState === 'challenge' ? 'PORTAL_CHALLENGE' : 'PORTAL_AUTH_REQUIRED',
        `No se pudo confirmar la sesión activa en ${adapter.displayName} tras la pausa.`,
      );
    }
    this.logger.success('Guard', `Sesión en ${adapter.displayName} revalidada. Reanudando búsqueda...`);
  }

  /** Espera confirmación humana por consola ([ENTER]) o por Telegram ("listo") sin exigir TTY en Docker. */
  private async waitForResume(consolePrompt: string): Promise<string> {
    if (!this.telegram.isEnabled) {
      return this.promptUser(consolePrompt);
    }
    if (!process.stdin.isTTY) {
      this.logger.info('Guard', 'Esperando confirmación "listo" en Telegram...');
      return (await this.telegram.waitForHumanIntervention()) ?? '';
    }

    const abortController = new AbortController();
    const consolePromise = this.promptUser(consolePrompt, abortController.signal);
    const telegramPromise = this.telegram.waitForHumanIntervention().then((reply) => {
      abortController.abort();
      return reply ?? '';
    });
    return Promise.race([consolePromise, telegramPromise]);
  }

  /** Lee una respuesta por teclado en consola local con soporte de cancelación vía AbortSignal. */
  private async promptUser(message: string, signal?: AbortSignal): Promise<string> {
    const readlineInterface = createInterface({ input, output });
    try {
      const answer = signal
        ? await readlineInterface.question(message, { signal })
        : await readlineInterface.question(message);
      return answer.trim();
    } catch {
      return '';
    } finally {
      readlineInterface.close();
    }
  }
}
