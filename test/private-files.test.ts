/**
 * Test Unitario + Integración — Seguridad y carga remota de archivos privados (private/)
 *
 * Verifica lista blanca, bloqueo de path traversal, firma mágica PDF, validación Zod,
 * sanitizado de tokens de Telegram y carga de adjuntos únicamente desde el chat autorizado.
 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LlmClient } from '../src/ai/llm.client.js';
import { ConfigService } from '../src/common/config.service.js';
import { sanitizeMessage } from '../src/common/errors.js';
import { ConsoleLoggerService } from '../src/common/logger.js';
import { SqliteService } from '../src/storage/sqlite.service.js';
import { StorageRepository } from '../src/storage/storage.repository.js';
import { TelegramAgentService } from '../src/telegram/telegram-agent.service.js';
import { TelegramBotService } from '../src/telegram/telegram-bot.service.js';
import { FetchLike, TelegramClient } from '../src/telegram/telegram.client.js';
import { TelegramScheduleService } from '../src/telegram/telegram-schedule.service.js';

const VALID_PROFILE_JSON = JSON.stringify({
  fullName: 'Persona Demo',
  email: 'persona@example.com',
  phone: '+54 11 0000-0000',
  city: 'Buenos Aires',
  country: 'Argentina',
  cvPdfPath: 'cv.pdf',
  yearsOfExperienceTotal: 3,
  experienceByTech: { typescript: 3, nodejs: 3 },
  englishLevel: 'Intermedio',
  salaryExpectations: {
    ARS: { min: 2000000, desired: 2400000, period: 'monthly' },
    USD: { min: 1200, desired: 1500, period: 'monthly' },
    EUR: { min: 1200, desired: 1500, period: 'monthly' },
  },
  noticePeriodDays: 0,
  workAuthorization: 'Autorizado legalmente',
  preferredWorkModes: ['remote', 'hybrid'],
  willingToRelocate: false,
  decisionRules: { minAiScore: 65, dealBreakers: [], mustMatch: ['Full Stack'] },
});

const VALID_SEARCHES_JSON = JSON.stringify({
  searches: [
    {
      id: 'ct-dev',
      portal: 'computrabajo',
      name: 'Computrabajo Dev',
      url: 'https://ar.computrabajo.com/trabajo-de-desarrollador?pubdate=7',
      enabled: true,
      maxPages: 5,
    },
  ],
});

const VALID_KEYWORDS_JSON = JSON.stringify({
  positive: ['typescript', 'nodejs'],
  negative: ['cobol'],
  language: ['must have'],
});

const VALID_CV_MD =
  '# Persona Demo\nIngeniero de software con experiencia en TypeScript, Node.js, NestJS, React y SQL.';

describe('Seguridad y carga de archivos privados (private/)', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'cazador-private-'));
  const config = new ConfigService(tempRoot, {
    PRIVATE_DIR: 'private',
    LLM_BASE_URL: 'https://integrate.api.nvidia.com/v1',
    LLM_API_KEY: 'nvapi-test',
    TELEGRAM_BOT_TOKEN: '123456789:AAFakeTelegramBotToken_123',
    TELEGRAM_CHAT_ID: '555111',
  });

  const sqlite = new SqliteService(config, ':memory:');
  const storage = new StorageRepository(sqlite);
  const schedule = new TelegramScheduleService(config, storage);
  const logger = new ConsoleLoggerService();

  after(() => {
    sqlite.onApplicationShutdown();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it('enmascara tokens de Telegram Bot API y API keys en sanitizeMessage', () => {
    const raw = 'Error en https://api.telegram.org/file/bot123456789:AAFake_XYZ/cv.pdf con nvapi-secret';
    const sanitized = sanitizeMessage(raw);
    assert.ok(!sanitized.includes('AAFake_XYZ'));
    assert.ok(!sanitized.includes('nvapi-secret'));
    assert.ok(sanitized.includes('bot[REDACTED]'));
    assert.ok(sanitized.includes('nvapi-[REDACTED]'));
  });

  it('bloquea path traversal, extensiones prohibidas, PDFs falsos y JSON inválido', () => {
    assert.throws(
      () => config.saveValidatedPrivateFile('../.env', Buffer.from('LLM_API_KEY=hack')),
      /seguridad/i,
    );
    assert.throws(
      () => config.saveValidatedPrivateFile('script.sh', Buffer.from('#!/bin/bash')),
      /no permitido/i,
    );
    assert.throws(
      () => config.saveValidatedPrivateFile('cv.pdf', Buffer.from('no es pdf')),
      /encabezado PDF/i,
    );
    assert.throws(
      () => config.saveValidatedPrivateFile('profile.json', Buffer.from('{"fullName": 123}')),
      /profile\.json inválido/i,
    );
  });

  it('recibe adjuntos solo del chat autorizado por Telegram y completa el estado ready', async () => {
    const sentMessages: string[] = [];
    const payloads: Record<string, Buffer> = {
      'docs/cv.md': Buffer.from(VALID_CV_MD, 'utf-8'),
      'docs/profile.json': Buffer.from(VALID_PROFILE_JSON, 'utf-8'),
      'docs/searches.json': Buffer.from(VALID_SEARCHES_JSON, 'utf-8'),
      'docs/keywords.json': Buffer.from(VALID_KEYWORDS_JSON, 'utf-8'),
      'docs/cv.pdf': Buffer.from('%PDF-1.7\n%%EOF', 'ascii'),
    };
    const fileMap: Record<string, string> = {
      f_cv: 'docs/cv.md',
      f_profile: 'docs/profile.json',
      f_searches: 'docs/searches.json',
      f_keywords: 'docs/keywords.json',
      f_pdf: 'docs/cv.pdf',
    };

    const mockUpdates = [
      {
        update_id: 100,
        message: { message_id: 1, chat: { id: 999888 }, document: { file_id: 'f_cv', file_name: 'cv.md' } },
      },
      {
        update_id: 101,
        message: { message_id: 2, chat: { id: 555111 }, document: { file_id: 'f_cv', file_name: 'cv.md' } },
      },
      {
        update_id: 102,
        message: { message_id: 3, chat: { id: 555111 }, document: { file_id: 'f_profile', file_name: 'profile.json' } },
      },
      {
        update_id: 103,
        message: { message_id: 4, chat: { id: 555111 }, document: { file_id: 'f_searches', file_name: 'searches.json' } },
      },
      {
        update_id: 104,
        message: { message_id: 5, chat: { id: 555111 }, document: { file_id: 'f_keywords', file_name: 'keywords.json' } },
      },
      {
        update_id: 105,
        message: { message_id: 6, chat: { id: 555111 }, document: { file_id: 'f_pdf', file_name: 'cv.pdf' } },
      },
    ];

    const mockFetch: FetchLike = (async (inputUrl: string | URL | Request, init?: RequestInit) => {
      const urlText = String(inputUrl);
      if (urlText.includes('/getUpdates')) {
        return new Response(JSON.stringify({ ok: true, result: mockUpdates }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (urlText.includes('/sendMessage')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { text: string };
        sentMessages.push(body.text);
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
      }
      if (urlText.includes('/getFile')) {
        const fileId = new URL(urlText).searchParams.get('file_id') ?? '';
        return new Response(JSON.stringify({ ok: true, result: { file_path: fileMap[fileId] } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (urlText.includes('/file/bot')) {
        const matched = Object.entries(payloads).find(([key]) => urlText.endsWith(key));
        return new Response(new Uint8Array(matched?.[1] ?? Buffer.alloc(0)), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as FetchLike;

    const bot = new TelegramBotService(
      config,
      new TelegramClient(config, logger, mockFetch),
      storage,
      new TelegramAgentService(new LlmClient(config), config, storage, schedule, logger),
      logger,
    );

    const processed = await bot.pollOnce();
    assert.equal(processed, 5);
    assert.equal(config.getPrivateFilesStatus().ready, true);
    assert.equal(existsSync(join(tempRoot, 'private', 'cv.pdf')), true);
    assert.ok(readFileSync(join(tempRoot, 'private', 'cv.md'), 'utf-8').includes('Persona Demo'));
    assert.ok(sentMessages.some((msg) => msg.includes('Configuración privada completa')));
  });
});
