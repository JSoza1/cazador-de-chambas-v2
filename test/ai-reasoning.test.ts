/**
 * Test Unitario + Integración — Módulo IA (LlmClient, JobEvaluatorService, FormReasonerService)
 *
 * Verifica la extracción de JSON con bloques <think>/markdown, el umbral minAiScore
 * y el razonamiento de preguntas de postulación con caché y detección de needsHuman.
 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { FormReasonerService } from '../src/ai/form-reasoner.service.js';
import { JobEvaluatorService } from '../src/ai/job-evaluator.service.js';
import { extractJsonString, FetchLike, LlmClient } from '../src/ai/llm.client.js';
import { CandidateBundle, ConfigService } from '../src/common/config.service.js';
import { SqliteService } from '../src/storage/sqlite.service.js';
import { StorageRepository } from '../src/storage/storage.repository.js';

const MOCK_CANDIDATE: CandidateBundle = {
  cvText: '# Demo\nDesarrollador Full Stack con 3 años en TypeScript, Node.js, NestJS y React.',
  policyHash: 'abc123',
  profile: {
    fullName: 'Candidato Demo',
    email: 'demo@example.com',
    phone: '+54 11 0000-0000',
    city: 'Buenos Aires',
    country: 'Argentina',
    yearsOfExperienceTotal: 3,
    experienceByTech: { typescript: 3, node: 3, react: 2 },
    englishLevel: 'Intermedio',
    salaryExpectations: {
      ARS: { min: 2000000, desired: 2400000, period: 'monthly' },
      USD: { min: 1200, desired: 1500, period: 'monthly' },
      EUR: { min: 1200, desired: 1500, period: 'monthly' },
    },
    noticePeriodDays: 0,
    workAuthorization: 'Argentina',
    willingToRelocate: false,
    preferredWorkModes: ['remote', 'hybrid'],
    allowedHybridLocations: ['buenos aires', 'caba'],
    decisionRules: { mustMatch: [], dealBreakers: [], minAiScore: 70 },
    extraFaq: {},
  },
};

describe('AI Module (OpenAI-compatible)', () => {
  const config = new ConfigService(process.cwd(), {
    LLM_BASE_URL: 'https://integrate.api.nvidia.com/v1',
    LLM_API_KEY: 'nvapi-test',
  });
  const sqlite = new SqliteService(config, ':memory:');
  const storage = new StorageRepository(sqlite);

  after(() => {
    sqlite.onApplicationShutdown();
  });

  it('extrae JSON limpio eliminando bloques <think> y fences markdown', () => {
    const raw = '<think>razonamiento interno</think>\n```json\n{"ok":true,"score":85}\n```';
    assert.deepEqual(JSON.parse(extractJsonString(raw)), { ok: true, score: 85 });
  });

  it('evalúa aptitud contra CV y aplica el umbral minAiScore', async () => {
    const mockFetch: FetchLike = (async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  fit: true,
                  score: 60, // Debajo de minAiScore=70 -> debe convertirse en fit=false
                  summary: 'Cumple parcialmente.',
                  matchedSkills: ['Node.js'],
                  missingRequirements: ['AWS'],
                  dealBreakerTriggered: null,
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as FetchLike;

    const evaluator = new JobEvaluatorService(new LlmClient(config, mockFetch));
    const result = await evaluator.evaluate(
      {
        portal: 'computrabajo',
        portalJobId: 'ABC123',
        jobKey: 'computrabajo:ABC123',
        title: 'Desarrollador Backend Node',
        company: 'Tech',
        location: 'Remoto',
        description: 'Buscamos desarrollador Node.js con experiencia en APIs.',
      },
      MOCK_CANDIDATE,
    );
    assert.equal(result.score, 60);
    assert.equal(result.fit, false);
  });

  it('razona preguntas de formulario y marca needsHuman si una opción no existe', async () => {
    const mockFetch: FetchLike = (async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  answers: [
                    {
                      fieldKey: 's1_f1',
                      value: 'Opción Inexistente',
                      confidence: 'high',
                      reasoning: 'Prueba defensiva',
                    },
                  ],
                  needsHuman: false,
                  humanReason: null,
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as FetchLike;

    const reasoner = new FormReasonerService(new LlmClient(config, mockFetch), storage);
    const plan = await reasoner.planStep(
      [
        {
          fieldKey: 's1_f1',
          type: 'select',
          label: 'Nivel de inglés',
          required: true,
          options: ['Básico', 'Intermedio', 'Avanzado'],
        },
      ],
      {
        portal: 'bumeran',
        portalJobId: '123456',
        jobKey: 'bumeran:123456',
        title: 'Dev Full Stack',
        company: 'Acme',
        location: 'Remoto',
        description: 'Descripción de prueba.',
      },
      MOCK_CANDIDATE,
    );

    assert.equal(plan.needsHuman, true);
    assert.equal(plan.answers[0]?.confidence, 'low');
  });

  it('interpreta respuestas libres por Telegram y persiste hechos en memoria (candidate_memory)', async () => {
    const mockFetch: FetchLike = (async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  action: 'fill',
                  answers: [
                    {
                      fieldKey: 's3_f4',
                      value: '24',
                      reasoning: '2 años equivalen a 24 meses.',
                    },
                  ],
                  learnedFacts: [
                    {
                      key: 'experiencia con herramientas de ia',
                      value: '24 meses (2 años)',
                    },
                  ],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as FetchLike;

    const reasoner = new FormReasonerService(new LlmClient(config, mockFetch), storage);
    const resolution = await reasoner.interpretHumanReply(
      'pone 2 años',
      [
        {
          fieldKey: 's3_f4',
          type: 'number',
          label: '¿Cuántos meses de experiencia tenés con herramientas de IA?',
          required: true,
        },
      ],
      {
        portal: 'indeed',
        portalJobId: 'abc123456789',
        jobKey: 'indeed:abc123456789',
        title: 'Desarrollador Full Stack',
        company: 'Acme',
        location: 'Remoto',
        description: 'Descripción de prueba.',
      },
      MOCK_CANDIDATE,
    );

    assert.equal(resolution.action, 'fill');
    assert.equal(resolution.answers[0]?.value, '24');
    assert.equal(resolution.learnedFacts.length, 1);

    const saved = storage.upsertCandidateFact(
      resolution.learnedFacts[0]!.key,
      resolution.learnedFacts[0]!.value,
      'telegram',
    );
    assert.equal(storage.listCandidateFacts().some((f) => f.factKey === saved.factKey), true);
    assert.equal(storage.deleteCandidateFact(saved.factKey), true);
  });
});
