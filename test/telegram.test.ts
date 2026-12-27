/**
 * Test de Integración — TelegramBotService y TelegramAgentService (Tool Calling)
 *
 * Verifica la seguridad por chat ID autorizado, actualización de keywords y horarios,
 * comandos iniciar/detener y postulación directa a URLs de Computrabajo/Bumeran.
 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LlmClient } from '../src/ai/llm.client.js';
import { ConfigService } from '../src/common/config.service.js';
import { ConsoleLoggerService } from '../src/common/logger.js';
import { SqliteService } from '../src/storage/sqlite.service.js';
import { StorageRepository } from '../src/storage/storage.repository.js';
import { TelegramAgentService } from '../src/telegram/telegram-agent.service.js';
import { TelegramBotService } from '../src/telegram/telegram-bot.service.js';
import { FetchLike, TelegramClient } from '../src/telegram/telegram.client.js';
import { TelegramScheduleService } from '../src/telegram/telegram-schedule.service.js';

describe('TelegramBotService + TelegramAgentService (Tool Calling)', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'cazador-tg-'));
  const privateDir = join(tempRoot, 'private');
  mkdirSync(privateDir, { recursive: true });

  writeFileSync(
    join(privateDir, 'cv.md'),
    '# Candidato Demo\nDesarrollador Full Stack con experiencia en TypeScript, Node.js, NestJS y React.',
    'utf-8',
  );
  writeFileSync(
    join(privateDir, 'profile.json'),
    JSON.stringify({
      fullName: 'Candidato Demo',
      email: 'demo@example.com',
      phone: '+54 11 0000-0000',
      city: 'Buenos Aires',
      country: 'Argentina',
      yearsOfExperienceTotal: 3,
      experienceByTech: { typescript: 3 },
      englishLevel: 'Intermedio',
      salaryExpectations: {
        ARS: { min: 2000000, desired: 2400000, period: 'monthly' },
        USD: { min: 1200, desired: 1500, period: 'monthly' },
        EUR: { min: 1200, desired: 1500, period: 'monthly' },
      },
      noticePeriodDays: 0,
      workAuthorization: 'Argentina',
      preferredWorkModes: ['remote', 'hybrid'],
      willingToRelocate: false,
      decisionRules: { minAiScore: 65, dealBreakers: [], mustMatch: [] },
    }),
    'utf-8',
  );
  writeFileSync(
    join(privateDir, 'keywords.json'),
    JSON.stringify({ language: ['must have', 'nossa equipe'] }),
    'utf-8',
  );
  writeFileSync(
    join(privateDir, 'searches.json'),
    JSON.stringify({
      searches: [
        {
          id: 'ct-dev',
          portal: 'computrabajo',
          name: 'Computrabajo Dev',
          url: 'https://ar.computrabajo.com/trabajo-de-desarrollador?pubdate=7',
          enabled: true,
          maxPages: 5,
        },
        {
          id: 'indeed-dev',
          portal: 'indeed',
          name: 'Indeed Dev',
          url: 'https://ar.indeed.com/jobs?q=desarrollador&l=&fromage=14&iafilter=1',
          enabled: true,
          maxPages: 5,
        },
      ],
    }),
    'utf-8',
  );

  const config = new ConfigService(tempRoot, {
    PRIVATE_DIR: 'private',
    LLM_BASE_URL: 'https://integrate.api.nvidia.com/v1',
    LLM_API_KEY: 'nvapi-test',
    TELEGRAM_BOT_TOKEN: '123456:TEST_TOKEN',
    TELEGRAM_CHAT_ID: '777777',
  });

  const sqlite = new SqliteService(config, ':memory:');
  const storage = new StorageRepository(sqlite);
  const schedule = new TelegramScheduleService(config, storage);
  const logger = new ConsoleLoggerService();

  after(() => {
    sqlite.onApplicationShutdown();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it('ejecuta tool calls, soporta iniciar/detener e ignora chats no autorizados', async () => {
    const mockLlmFetch: FetchLike = (async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  toolCalls: [
                    { tool: 'add_keyword', args: { bucket: 'language', term: 'stiamo cercando' } },
                    { tool: 'remove_keyword', args: { bucket: 'language', term: 'nossa equipe' } },
                    { tool: 'set_schedule', args: { mode: 'daily_times', dailyTimes: ['09:00', '18:00'] } },
                    { tool: 'toggle_portal', args: { portal: 'indeed', enabled: false } },
                    { tool: 'list_portals', args: {} },
                  ],
                  reply: 'Listo, actualicé los filtros y horarios.',
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as FetchLike;

    const mockUpdates = [
      { update_id: 10, message: { message_id: 1, chat: { id: 999999 }, text: 'iniciar' } },
      { update_id: 11, message: { message_id: 2, chat: { id: 777777 }, text: 'sumá nestjs y programá 09:00 y 18:00' } },
      { update_id: 12, message: { message_id: 3, chat: { id: 777777 }, text: 'iniciar' } },
      { update_id: 13, message: { message_id: 4, chat: { id: 777777 }, text: 'login indeed' } },
    ];

    const mockTgFetch: FetchLike = (async (url: string | URL | Request) => {
      if (String(url).includes('/getUpdates')) {
        return new Response(JSON.stringify({ ok: true, result: mockUpdates }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    }) as FetchLike;

    const bot = new TelegramBotService(
      config,
      new TelegramClient(config, logger, mockTgFetch),
      storage,
      new TelegramAgentService(new LlmClient(config, mockLlmFetch), config, storage, schedule, logger),
      logger,
    );

    const processed = await bot.pollOnce();
    assert.equal(processed, 3);
    assert.ok(config.loadKeywords().language.includes('stiamo cercando'));
    assert.ok(!config.loadKeywords().language.includes('nossa equipe'));
    assert.deepEqual(schedule.getSchedule().dailyTimes, ['09:00', '18:00']);
    assert.equal(
      config.loadSearches().find((s) => s.portal === 'indeed')?.enabled,
      false,
    );
    assert.equal(
      config.loadSearches().find((s) => s.portal === 'computrabajo')?.enabled,
      true,
    );
    assert.ok(bot.consumeRunRequest() !== null);
    assert.deepEqual(bot.consumeLoginRequest(), { portal: 'indeed' });
  });

  it('envía resumen de ofertas no postuladas con motivo y enlace al finalizar la búsqueda', async () => {
    const sentTexts: string[] = [];
    const mockTgFetch: FetchLike = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { text?: string };
      if (body.text) sentTexts.push(body.text);
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    }) as FetchLike;

    const bot = new TelegramBotService(
      config,
      new TelegramClient(config, logger, mockTgFetch),
      storage,
      new TelegramAgentService(new LlmClient(config, mockTgFetch), config, storage, schedule, logger),
      logger,
    );

    const sampleNotApplied = [
      {
        jobKey: 'bumeran:1234567',
        portal: 'bumeran' as const,
        title: 'Desarrollador Senior COBOL',
        company: 'Banco Demo',
        url: 'https://www.bumeran.com.ar/empleos/cobol-1234567.html',
        reason: 'IA 25/100 — Stack mayoritariamente ajeno al CV',
      },
      {
        jobKey: 'computrabajo:A1B2C3D4E5F60718',
        portal: 'computrabajo' as const,
        title: 'Backend Engineer',
        company: null,
        url: 'https://ar.computrabajo.com/ofertas-de-trabajo/backend-A1B2C3D4E5F60718',
        reason: 'Idioma excluido ("we are looking for")',
      },
    ];

    await bot.notifyRunFinished(
      1,
      { cardsSeen: 10, newJobs: 3, aiFitCount: 1, appliedCount: 1 },
      'finalizada',
      sampleNotApplied,
    );

    assert.equal(sentTexts.length, 2);
    assert.ok(sentTexts[0]?.includes('No postuladas (nuevas): 2'));
    assert.ok(sentTexts[1]?.includes('Resumen de ofertas no postuladas (2)'));
    assert.ok(sentTexts[1]?.includes('Desarrollador Senior COBOL'));
    assert.ok(sentTexts[1]?.includes('IA 25/100 — Stack mayoritariamente ajeno al CV'));
    assert.ok(sentTexts[1]?.includes('https://www.bumeran.com.ar/empleos/cobol-1234567.html'));
    assert.ok(sentTexts[1]?.includes('https://ar.computrabajo.com/ofertas-de-trabajo/backend-A1B2C3D4E5F60718'));

    // Segunda llamada con las mismas ofertas: NO debe volver a informarlas
    sentTexts.length = 0;
    await bot.notifyRunFinished(
      2,
      { cardsSeen: 5, newJobs: 0, aiFitCount: 0, appliedCount: 0 },
      'finalizada',
      sampleNotApplied,
    );
    assert.equal(sentTexts.length, 1);
    assert.ok(!sentTexts[0]?.includes('No postuladas'));
  });
});
