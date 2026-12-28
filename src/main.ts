import 'reflect-metadata';
import { existsSync } from 'node:fs';
import { NestFactory } from '@nestjs/core';
import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { AppModule } from './app.module.js';
import { LlmClient } from './ai/llm.client.js';
import { BrowserService } from './browser/browser.service.js';
import { ApplyModeSchema, PortalIdSchema } from './common/config.schema.js';
import { ConfigService } from './common/config.service.js';
import { AppError, toAppError } from './common/errors.js';
import { ConsoleLoggerService } from './common/logger.js';
import { OrchestratorService } from './orchestrator/orchestrator.service.js';
import { PortalRegistryService } from './portals/portal-registry.service.js';
import { StorageRepository } from './storage/storage.repository.js';
import { TelegramBotService } from './telegram/telegram-bot.service.js';
import { TelegramClient } from './telegram/telegram.client.js';
import { TelegramScheduleService } from './telegram/telegram-schedule.service.js';

/** Imprime la lista de comandos CLI disponibles y sus modos de ejecución. */
function printHelp(): void {
  console.log(`
cazador-de-chambas-v2 — Agente CLI Multi-Portal (Computrabajo + Bumeran + Indeed | NestJS Standalone + IA + Telegram)

Comandos disponibles:
  npm run cli -- check-config                        Valida .env, private/cv.md, private/profile.json, private/searches.json y private/keywords.json
  npm run cli -- test-llm                            Prueba la conexión y salida JSON con el proveedor de IA configurado
  npm run cli -- test-telegram                       Envía un mensaje de prueba al chat de Telegram configurado en .env
  npm run cli -- login [computrabajo|bumeran|indeed] Abre Chromium visible para iniciar sesión en los portales configurados
  npm run cli -- run                                 Ejecuta una búsqueda usando APPLY_MODE de .env
  npm run cli -- run --mode=dry-run                  Solo evalúa ofertas con IA contra tu CV (sin postular)
  npm run cli -- run --mode=fill-and-pause           Completa preguntas con IA y pausa antes de enviar
  npm run cli -- run --mode=auto-submit              Postula automáticamente cuando la confianza es alta
  npm run cli -- apply-url <url> [--mode=...]        Postula directo a una oferta puntual de Computrabajo, Bumeran o Indeed
  npm run cli -- inspect-dom <portal|url>            Inspecciona tarjetas y botones en vivo para calibrar selectores
  npm run cli -- daemon [--mode=...] [--headless|--visible] Corre ciclos escuchando Telegram (acepta archivos private/ adjuntos si faltan)
  npm run start                                  Compila y arranca el agente completo (daemon + auto-submit + headless + Telegram)
  npm run start:visible                          Igual que start, pero con ventana de Chromium visible para observar/intervenir
  npm run cli -- stats                         Muestra resumen de ofertas por portal/estado, postulaciones y últimos errores
  npm run cli -- help                          Muestra esta ayuda
`);
}

/** Parsea el flag opcional `--mode=<dry-run|fill-and-pause|auto-submit>` desde los argumentos CLI. */
function parseModeFlag(cliArgs: string[]) {
  const modeFlag = cliArgs.find((argument) => argument.startsWith('--mode='));
  if (!modeFlag) return undefined;
  const rawMode = modeFlag.slice('--mode='.length);
  const parsedMode = ApplyModeSchema.safeParse(rawMode);
  if (!parsedMode.success) {
    throw new AppError(
      'CONFIG_INVALID',
      `Modo inválido "${rawMode}". Usá dry-run, fill-and-pause o auto-submit.`,
    );
  }
  return parsedMode.data;
}

/**
 * Checklist inicial previo al arranque del agente para validar IA, Telegram, perfil, búsquedas y keywords.
 */
function runStartupChecklist(params: {
  config: ConfigService;
  logger: ConsoleLoggerService;
  telegramEnabled: boolean;
  effectiveMode: string;
  scheduleDescription?: string;
  allowNoEnabledSearches?: boolean;
}): void {
  const { config, logger, telegramEnabled, effectiveMode, scheduleDescription, allowNoEnabledSearches } =
    params;
  const baseUrl = config.env.LLM_BASE_URL.replace(/\/+$/, '');
  const isLocalLlm =
    baseUrl.startsWith('http://localhost') || baseUrl.startsWith('http://127.0.0.1');
  const hasApiKey = config.env.LLM_API_KEY.trim().length > 0;

  logger.info('Checklist', '📋 --- Verificación inicial del sistema ---');

  if (hasApiKey || isLocalLlm) {
    logger.success(
      'Checklist',
      `🧠 IA: ${config.env.LLM_MODEL} (${isLocalLlm ? 'local' : 'API key OK'})`,
    );
  } else {
    throw new AppError(
      'LLM_AUTH_ERROR',
      'Falta LLM_API_KEY en .env para conectar con el proveedor de IA.',
    );
  }

  if (telegramEnabled) {
    logger.success('Checklist', `💬 Telegram: ACTIVO (chat=${config.env.TELEGRAM_CHAT_ID})`);
  } else {
    logger.warn(
      'Checklist',
      '💬 Telegram: DESACTIVADO (completá TELEGRAM_BOT_TOKEN y TELEGRAM_CHAT_ID en .env para habilitar alertas y agente).',
    );
  }

  const candidate = config.loadCandidateBundle();
  const hasPdf = Boolean(candidate.cvPdfAbsolutePath && existsSync(candidate.cvPdfAbsolutePath));
  logger.success(
    'Checklist',
    `👤 Perfil y CV: ${candidate.profile.fullName} | PDF=${hasPdf ? 'OK' : 'no configurado'} | policyHash=${candidate.policyHash}`,
  );

  const searches = config.loadSearches();
  const enabledSearches = searches.filter((entry) => entry.enabled);
  if (enabledSearches.length === 0) {
    if (!allowNoEnabledSearches) {
      throw new AppError('CONFIG_INVALID', 'No hay búsquedas habilitadas en private/searches.json.');
    }
    logger.warn(
      'Checklist',
      `⚠️  Búsquedas: 0/${searches.length} activas (enviá searches.json o activá búsquedas por Telegram).`,
    );
  } else {
    const portalsUsed = Array.from(new Set(enabledSearches.map((s) => s.portal))).join(', ');
    logger.success(
      'Checklist',
      `🔍 Búsquedas: ${enabledSearches.length}/${searches.length} activas (portales: ${portalsUsed})`,
    );
  }

  const keywords = config.loadKeywords();
  logger.success(
    'Checklist',
    `🏷️  Filtro idioma: ${keywords.language.length} frases`,
  );

  const schedulePart = scheduleDescription ? ` | ${scheduleDescription}` : '';
  logger.info(
    'Checklist',
    `⚙️  Ejecución: modo=${effectiveMode} | headless=${config.env.HEADLESS}${schedulePart}`,
  );
  logger.info('Checklist', '----------------------------------------');
}

/** Punto de entrada principal: inicializa NestJS en modo standalone y despacha el comando CLI elegido. */
async function bootstrap(): Promise<void> {
  const command = process.argv[2] ?? 'help';
  if (command === 'help' || command === '--help' || command === '-h') {
    printHelp();
    return;
  }

  if (process.argv.includes('--headless')) {
    process.env.HEADLESS = 'true';
  } else if (process.argv.includes('--visible')) {
    process.env.HEADLESS = 'false';
  }

  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn'],
  });
  app.enableShutdownHooks();

  const logger = app.get(ConsoleLoggerService);
  const config = app.get(ConfigService);
  const storage = app.get(StorageRepository);

  try {
    switch (command) {
      case 'check-config': {
        const telegramBot = app.get(TelegramBotService);
        const scheduleService = app.get(TelegramScheduleService);
        runStartupChecklist({
          config,
          logger,
          telegramEnabled: telegramBot.isEnabled,
          effectiveMode: config.env.APPLY_MODE,
          scheduleDescription: scheduleService.describeSchedule(),
        });
        break;
      }

      case 'test-llm': {
        logger.info('AI', `Probando conexión con ${config.env.LLM_MODEL}...`);
        const llmClient = app.get(LlmClient);
        const result = await llmClient.testConnection();
        logger.success('AI', `Conexión exitosa con ${result.model}: "${result.reply}"`);
        break;
      }

      case 'test-telegram': {
        logger.info('Telegram', 'Enviando mensaje de prueba a Telegram...');
        const telegramClient = app.get(TelegramClient);
        await telegramClient.testConnection();
        logger.success('Telegram', 'Mensaje de prueba enviado correctamente.');
        break;
      }

      case 'login': {
        const portalArg = process.argv[3];
        const registry = app.get(PortalRegistryService);
        const browser = app.get(BrowserService);
        const targets = portalArg
          ? [registry.getAdapter(PortalIdSchema.parse(portalArg))]
          : registry.listAdapters();

        const page = await browser.open({ forceVisible: true });
        for (const adapter of targets) {
          logger.info(
            'Login',
            `Abriendo ${adapter.displayName} (${adapter.loginUrl})... Iniciá sesión manualmente si hace falta.`,
          );
          await page.goto(adapter.loginUrl, { waitUntil: 'domcontentloaded' });
          const rl = createInterface({ input, output });
          try {
            await rl.question(
              `\nPresioná [ENTER] cuando ya hayas iniciado sesión en ${adapter.displayName}... `,
            );
          } finally {
            rl.close();
          }
          logger.success('Login', `Sesión guardada para ${adapter.displayName}.`);
        }
        break;
      }

      case 'run': {
        const modeOverride = parseModeFlag(process.argv.slice(3));
        const telegramBot = app.get(TelegramBotService);
        runStartupChecklist({
          config,
          logger,
          telegramEnabled: telegramBot.isEnabled,
          effectiveMode: modeOverride ?? config.env.APPLY_MODE,
        });
        const orchestrator = app.get(OrchestratorService);
        await orchestrator.runOnce(modeOverride);
        break;
      }

      case 'apply-url': {
        const args = process.argv.slice(3);
        const targetUrl = args.find((argument) => !argument.startsWith('--'));
        if (!targetUrl) {
          throw new AppError(
            'CONFIG_INVALID',
            'Falta la URL. Uso: npm run cli -- apply-url <url-computrabajo-o-bumeran> [--mode=fill-and-pause]',
          );
        }
        const modeOverride = parseModeFlag(args) ?? 'fill-and-pause';
        const orchestrator = app.get(OrchestratorService);
        await orchestrator.applyByUrl(targetUrl, modeOverride);
        break;
      }

      case 'inspect-dom': {
        const arg = process.argv[3] ?? 'computrabajo';
        const registry = app.get(PortalRegistryService);
        const browser = app.get(BrowserService);
        const isUrl = arg.startsWith('http://') || arg.startsWith('https://');
        const targetUrl = isUrl
          ? arg
          : registry.getAdapter(PortalIdSchema.parse(arg)).homeUrl;

        const page = await browser.open({ forceVisible: true });
        await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
        await browser.humanDelay(3000, 4000);

        const snapshot = await page.evaluate(() => ({
          url: window.location.href,
          title: document.title,
          linksSample: Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href]'))
            .filter((a) => /ofertas-de-trabajo|empleos|viewjob|rc\/clk/i.test(a.href))
            .slice(0, 10)
            .map((a) => ({ text: a.innerText.trim().slice(0, 80), href: a.href })),
          buttonsSample: Array.from(document.querySelectorAll<HTMLElement>('button, a'))
            .filter((el) => /postular|aplicar|siguiente|ingresar/i.test(el.innerText || ''))
            .slice(0, 10)
            .map((el) => ({
              tag: el.tagName.toLowerCase(),
              text: el.innerText.trim().slice(0, 60),
              href: el.getAttribute('href'),
            })),
        }));
        console.log('\n=== DOM SNAPSHOT ===');
        console.log(JSON.stringify(snapshot, null, 2));
        break;
      }

      case 'daemon': {
        const defaultModeOverride = parseModeFlag(process.argv.slice(3));
        const orchestrator = app.get(OrchestratorService);
        const browser = app.get(BrowserService);
        const telegramBot = app.get(TelegramBotService);
        const scheduleService = app.get(TelegramScheduleService);

        let stopRequested = false;
        const onSignal = () => {
          stopRequested = true;
          telegramBot.stopPolling();
        };
        process.once('SIGINT', onSignal);
        process.once('SIGTERM', onSignal);

        const initialPrivateStatus = config.getPrivateFilesStatus();
        if (!initialPrivateStatus.ready && telegramBot.isEnabled) {
          logger.warn(
            'Checklist',
            `📂 Faltan archivos privados obligatorios en ${config.privateDir}: ${initialPrivateStatus.missingRequired.join(', ')}`,
          );
          logger.info(
            'Daemon',
            '💬 Telegram activo: enviá los archivos faltantes como adjuntos al chat autorizado para iniciar automáticamente.',
          );

          telegramBot.startPolling();
          await telegramBot.notifyMissingPrivateFiles(
            initialPrivateStatus.missingRequired,
            initialPrivateStatus.optionalPdfPath,
          );

          while (!stopRequested && !config.getPrivateFilesStatus().ready) {
            await new Promise((resolvePromise) => setTimeout(resolvePromise, 2000));
          }
          if (stopRequested) break;

          await telegramBot.notifyPrivateFilesReady();
        }

        // Si hay cualquier error de configuración en private/ con Telegram activo, esperar sin crashear para poder corregirlo por chat
        let notifiedConfigError = false;
        while (!stopRequested) {
          try {
            runStartupChecklist({
              config,
              logger,
              telegramEnabled: telegramBot.isEnabled,
              effectiveMode: defaultModeOverride ?? config.env.APPLY_MODE,
              scheduleDescription: scheduleService.describeSchedule(),
              allowNoEnabledSearches: telegramBot.isEnabled,
            });
            break;
          } catch (checklistError) {
            if (!telegramBot.isEnabled) {
              throw checklistError;
            }
            const appErr = toAppError(checklistError);
            if (!notifiedConfigError) {
              logger.warn('Daemon', `Esperando corrección de configuración vía Telegram: ${appErr.message}`);
              telegramBot.startPolling();
              await telegramBot.notifyInterventionNeeded(
                'Configuración',
                `${appErr.message}\n\nEnviame el archivo corregido por este chat (cv.md, profile.json, searches.json o keywords.json) y arranco automáticamente.`,
              );
              notifiedConfigError = true;
            }
            await new Promise((resolvePromise) => setTimeout(resolvePromise, 3000));
          }
        }
        if (stopRequested) break;
        if (notifiedConfigError) {
          await telegramBot.notifyPrivateFilesReady();
        }

        telegramBot.startPolling();
        logger.info(
          'Daemon',
          `Modo continuo iniciado (${scheduleService.describeSchedule()} | Telegram=${telegramBot.isEnabled ? 'activo' : 'desactivado'}). Ctrl+C para salir.`,
        );

        let lastRunTimestampMs: number | null = null;
        let lastDailySlotKey: string | null = null;

        while (!stopRequested) {
          const loginRequest = telegramBot.consumeLoginRequest();
          if (loginRequest) {
            try {
              await orchestrator.loginPortal(loginRequest.portal);
            } catch (loginError) {
              const appErr = toAppError(loginError);
              logger.error('Daemon', `Error en login: ${appErr.message}`, appErr.code);
              await telegramBot.notifyInterventionNeeded('Login', `${appErr.code}: ${appErr.message}`);
            } finally {
              await browser.close();
            }
            if (!stopRequested) {
              logger.info(
                'Daemon',
                `💤 Esperando próxima ejecución (${scheduleService.describeSchedule()}) o comando en Telegram...`,
              );
            }
            continue;
          }

          const applyRequest = telegramBot.consumeApplyRequest();
          if (applyRequest) {
            const effectiveMode =
              applyRequest.mode ?? defaultModeOverride ?? config.env.APPLY_MODE;
            try {
              await orchestrator.applyByUrl(applyRequest.url, effectiveMode);
            } catch (applyError) {
              const appErr = toAppError(applyError);
              logger.error('Daemon', `Error en apply-url: ${appErr.message}`, appErr.code);
              await telegramBot.notifyInterventionNeeded(
                'ApplyUrl',
                `${appErr.code}: ${appErr.message}`,
              );
            } finally {
              await browser.close();
            }
            if (!stopRequested) {
              logger.info(
                'Daemon',
                `💤 Esperando próxima ejecución (${scheduleService.describeSchedule()}) o comando en Telegram...`,
              );
            }
            continue;
          }

          const manualRequest = telegramBot.consumeRunRequest();
          const dueCheck = scheduleService.isDueNow(lastRunTimestampMs, lastDailySlotKey);

          if (manualRequest || dueCheck.due) {
            const effectiveMode = manualRequest?.mode ?? defaultModeOverride;
            if (dueCheck.slotKey) lastDailySlotKey = dueCheck.slotKey;
            lastRunTimestampMs = Date.now();

            try {
              await orchestrator.runOnce(effectiveMode);
            } catch (cycleError) {
              const appErr = toAppError(cycleError);
              logger.error('Daemon', `Error en ciclo: ${appErr.message}`, appErr.code);
              await telegramBot.notifyInterventionNeeded(
                'Daemon',
                `${appErr.code}: ${appErr.message}`,
              );
            } finally {
              await browser.close();
            }

            if (!stopRequested) {
              logger.info(
                'Daemon',
                `💤 Esperando próxima ejecución (${scheduleService.describeSchedule()}) o comando "iniciar" en Telegram...`,
              );
            }
          }

          await new Promise((resolvePromise) => setTimeout(resolvePromise, 2000));
        }
        break;
      }

      case 'stats': {
        const stats = storage.getStats();
        console.log('\n=== Estadísticas cazador-de-chambas-v2 ===');
        console.log(
          `Postulaciones enviadas hoy: ${stats.appliedToday}/${config.env.MAX_APPLICATIONS_PER_DAY}`,
        );
        console.log('Ofertas por portal:', stats.jobsByPortal);
        console.log('Ofertas por estado:', stats.jobsByStatus);
        console.log(`Últimas búsquedas (${stats.recentRuns.length}):`, stats.recentRuns);
        if (stats.recentErrors.length > 0) {
          console.log(`Últimos errores (${stats.recentErrors.length}):`, stats.recentErrors);
        }
        break;
      }

      default: {
        logger.error('CLI', `Comando desconocido: "${command}"`);
        printHelp();
        process.exitCode = 1;
      }
    }
  } catch (error) {
    const appError = toAppError(error);
    logger.error('CLI', appError.message, appError.code);
    process.exitCode = 1;
  } finally {
    await app.close();
  }
}

void bootstrap();
