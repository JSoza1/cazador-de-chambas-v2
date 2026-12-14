import { Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import type { CandidateBundle } from '../common/config.service.js';
import { StorageRepository } from '../storage/storage.repository.js';
import type { JobContext } from './job-evaluator.service.js';
import { LlmClient } from './llm.client.js';

export type PortalFieldType =
  | 'text'
  | 'number'
  | 'tel'
  | 'email'
  | 'textarea'
  | 'select'
  | 'radio'
  | 'checkbox'
  | 'file';

export interface PortalFormField {
  fieldKey: string;
  type: PortalFieldType;
  label: string;
  required: boolean;
  options?: string[];
  currentValue?: string;
  validationError?: string;
}

const FormAnswerSchema = z.object({
  fieldKey: z.string(),
  value: z.string(),
  confidence: z.enum(['high', 'medium', 'low']),
  reasoning: z.string(),
});

const FormStepPlanSchema = z.object({
  answers: z.array(FormAnswerSchema),
  needsHuman: z.boolean(),
  humanReason: z.string().nullable().default(null),
});

export interface FormAnswer {
  fieldKey: string;
  value: string;
  confidence: 'high' | 'medium' | 'low';
  reasoning: string;
  source: 'ai' | 'cache' | 'human';
}

export interface FormStepPlan {
  answers: FormAnswer[];
  needsHuman: boolean;
  humanReason: string | null;
}

const HumanReplyInterpretationSchema = z.object({
  action: z.enum(['fill', 'continue', 'cancel']),
  answers: z
    .array(
      z.object({
        fieldKey: z.string(),
        value: z.string(),
        reasoning: z.string().default(''),
      }),
    )
    .default([]),
  learnedFacts: z
    .array(
      z.object({
        key: z.string().min(2),
        value: z.string().min(1),
      }),
    )
    .default([]),
});

export interface HumanReplyResolution {
  action: 'fill' | 'continue' | 'cancel';
  answers: FormAnswer[];
  learnedFacts: Array<{ key: string; value: string }>;
}

/**
 * Normaliza etiquetas de preguntas de formulario para reutilizar respuestas en SQLite (answer_cache).
 */
export function normalizeQuestionKey(label: string, fieldType: string): string {
  return `${fieldType}::${label
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()}`;
}

/**
 * Razonador de preguntas de postulación (Computrabajo, Bumeran e Indeed).
 * - Resuelve primero desde caché local y adjunta CV PDF si corresponde.
 * - Razona los campos restantes con IA respetando reglas anti-alucinación y formato numérico limpio.
 */
@Injectable()
export class FormReasonerService {
  constructor(
    @Inject(LlmClient) private readonly llm: LlmClient,
    @Inject(StorageRepository) private readonly storage: StorageRepository,
  ) {}

  /**
   * Planifica las respuestas de todos los campos de un paso de formulario:
   * 1) adjunta CV PDF si corresponde, 2) reutiliza respuestas confirmadas en SQLite,
   * 3) consulta al LLM para los campos restantes y valida que toda opción elegida exista.
   */
  async planStep(
    fields: PortalFormField[],
    job: JobContext,
    candidate: CandidateBundle,
  ): Promise<FormStepPlan> {
    const resolvedFromCache: FormAnswer[] = [];
    const pendingForAi: PortalFormField[] = [];

    for (const field of fields) {
      if (field.type === 'file' && candidate.cvPdfAbsolutePath) {
        resolvedFromCache.push({
          fieldKey: field.fieldKey,
          value: candidate.cvPdfAbsolutePath,
          confidence: 'high',
          reasoning: 'Ruta de CV PDF configurada en private/profile.json.',
          source: 'cache',
        });
        continue;
      }

      if (!field.validationError) {
        const cacheKey = normalizeQuestionKey(field.label, field.type);
        const cached = this.storage.getCachedAnswer(cacheKey);
        if (cached) {
          const validCachedOption =
            !field.options?.length || field.options.includes(cached.answer_value);
          if (validCachedOption) {
            resolvedFromCache.push({
              fieldKey: field.fieldKey,
              value: cached.answer_value,
              confidence: 'high',
              reasoning: 'Respuesta reutilizada desde caché confirmado en SQLite.',
              source: 'cache',
            });
            continue;
          }
        }
      }

      pendingForAi.push(field);
    }

    if (pendingForAi.length === 0) {
      return {
        answers: resolvedFromCache,
        needsHuman: false,
        humanReason: null,
      };
    }

    const learnedFacts = this.storage.listCandidateFacts();
    const learnedFactsBlock =
      learnedFacts.length > 0
        ? [
            '=== DATOS EXTRA APRENDIDOS DEL CANDIDATO (MEMORIA PERSISTENTE) ===',
            ...learnedFacts.map((fact) => `- ${fact.factKey}: ${fact.factValue}`),
            '',
          ]
        : [];

    const systemPrompt = [
      'Eres un asistente experto que completa preguntas de postulación en portales de empleo (Computrabajo, Bumeran e Indeed) en nombre del candidato.',
      'REGLAS ESTRICTAS:',
      '1. Basate ÚNICAMENTE en el CV, el perfil JSON y los "DATOS EXTRA APRENDIDOS (MEMORIA PERSISTENTE)" del candidato. Nunca inventes años de experiencia, títulos, certificaciones ni datos legales.',
      '2. Para campos tipo "select" o "radio", el valor "value" DEBE ser exactamente una de las opciones listadas en "options". Si el candidato tiene disponibilidad inmediata (`noticePeriodDays: 0`) y las opciones son rangos de tiempo (ej. "1 semana", "Entre 2 y 3 semanas", "Más de 4 semanas"), elegí la opción más corta disponible ("1 semana").',
      '3. Para campos tipo "number" O cualquier pregunta que pida una cifra numérica (remuneración pretendida, expectativa salarial, años de experiencia, cantidad, aunque el input sea tipo "text"), devolvé ÚNICAMENTE dígitos enteros sin puntos, sin comas, sin símbolos ni texto de moneda (ej. "2200000", "1200", "3", "0"). Si el candidato no tiene experiencia en esa tecnología, devolvé "0".',
      '3b. REGLA SALARIAL INTELIGENTE: en preguntas de salario/remuneración pretendida, revisá primero la descripción de la oferta. Las cifras del perfil (`min`/`desired`) son referencia full-time; si la oferta es medio tiempo (part-time), escalá proporcionalmente al 50%. Si la oferta ya declara un sueldo fijo o rango salarial mayor o igual al mínimo proporcional, respondé con ese monto ofrecido (o el límite superior del rango ofrecido si es menor que "desired") para evitar descartes automáticos. Solo usá "desired" cuando la oferta no mencione salario.',
      '4. Para campos tipo "checkbox", devolvé "true" o "false".',
      '5. Si un campo trae "validationError", corregí el formato según ese mensaje de error.',
      '6. Si un campo NO es obligatorio ("required": false) y no tenés el dato, devolvé value="" con confidence="high" y NO marques needsHuman=true: dejalo en blanco para avanzar.',
      '7. Si un campo OBLIGATORIO ("required": true) no puede responderse de forma segura con los datos del candidato, marcá confidence="low", needsHuman=true y explicá en humanReason.',
      '8. Respondé ÚNICAMENTE con JSON válido con esta estructura exacta:',
      '{',
      '  "answers": [',
      '    { "fieldKey": "...", "value": "...", "confidence": "high|medium|low", "reasoning": "..." }',
      '  ],',
      '  "needsHuman": boolean,',
      '  "humanReason": string | null',
      '}',
    ].join('\n');

    const userPrompt = [
      '=== CANDIDATO ===',
      JSON.stringify(candidate.profile, null, 2),
      '',
      ...learnedFactsBlock,
      '=== CV ===',
      candidate.cvText.slice(0, 6000),
      '',
      '=== OFERTA ===',
      `Portal: ${job.portal} | Título: ${job.title} | Empresa: ${job.company ?? 'Desconocida'} | Ubicación: ${job.location ?? 'N/A'}`,
      `Descripción (extracto): ${job.description.slice(0, 2500)}`,
      '',
      '=== PREGUNTAS / CAMPOS DEL FORMULARIO ===',
      JSON.stringify(pendingForAi, null, 2),
    ].join('\n');

    const aiPlan = await this.llm.completeJson(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      FormStepPlanSchema,
      { temperature: 0.1 },
    );

    const fieldMap = new Map(pendingForAi.map((field) => [field.fieldKey, field]));
    let needsHuman = aiPlan.needsHuman;
    let humanReason = aiPlan.humanReason;

    const validatedAiAnswers: FormAnswer[] = aiPlan.answers.map((answer) => {
      const field = fieldMap.get(answer.fieldKey);
      if (field?.options?.length && !field.options.includes(answer.value)) {
        needsHuman = true;
        humanReason =
          humanReason ??
          `La IA devolvió "${answer.value}" para "${field.label}", que no coincide con las opciones disponibles.`;
        return { ...answer, confidence: 'low', source: 'ai' };
      }
      if (field?.required && answer.confidence === 'low') {
        needsHuman = true;
        humanReason = humanReason ?? `Baja confianza en campo obligatorio: "${field.label}"`;
      }
      return { ...answer, source: 'ai' };
    });

    const answeredKeys = new Set([
      ...resolvedFromCache.map((answer) => answer.fieldKey),
      ...validatedAiAnswers.map((answer) => answer.fieldKey),
    ]);
    for (const field of pendingForAi) {
      if (field.required && !answeredKeys.has(field.fieldKey)) {
        needsHuman = true;
        humanReason = humanReason ?? `Falta respuesta para campo obligatorio: "${field.label}"`;
      }
    }

    return {
      answers: [...resolvedFromCache, ...validatedAiAnswers],
      needsHuman,
      humanReason,
    };
  }

  /**
   * Interpreta una respuesta libre enviada por el usuario en Telegram/consola (ej. "pone 24", "2 años", "Sí")
   * frente a los campos con duda, devuelve los valores exactos a completar y extrae hechos reutilizables
   * para guardar en la memoria persistente del candidato (`candidate_memory`).
   */
  async interpretHumanReply(
    userReply: string,
    pendingFields: PortalFormField[],
    job: JobContext,
    candidate: CandidateBundle,
  ): Promise<HumanReplyResolution> {
    const systemPrompt = [
      'Eres un asistente que interpreta la respuesta en lenguaje natural del candidato (enviada por Telegram) para completar campos pendientes de un formulario de postulación.',
      'REGLAS:',
      '1. Si el usuario pide cancelar/saltar/descartar la oferta -> devolvé action="cancel".',
      '2. Si el usuario solo dice que ya lo completó manualmente en el navegador ("continuar", "listo", "ya está") sin dar un dato -> devolvé action="continue".',
      '3. Si el usuario da uno o más datos (ej. "pone 2", "2 años", "24 meses", "Sí", "No", "en la primera 24 y en la segunda Sí") -> devolvé action="fill" con los valores exactos adaptados a cada campo en "answers":',
      '   - Si la pregunta pide MESES y el usuario dice "2 años", convertí a "24" (solo dígitos enteros si es numérico).',
      '   - Si la pregunta pide AÑOS y el usuario dice "18 meses", convertí a "1" o "2" según corresponda (solo dígitos enteros si es numérico).',
      '   - Si el campo es "select" o "radio", "value" DEBE coincidir exactamente con una de las opciones listadas en "options".',
      '4. En "learnedFacts", extraé cada dato nuevo como un hecho general reutilizable para futuras postulaciones (clave descriptiva corta en español, ej. "experiencia con herramientas de ia (chatgpt, copilot, devin, windsurf)" y valor claro, ej. "24 meses (2 años)").',
      '5. Respondé ÚNICAMENTE con JSON válido:',
      '{ "action": "fill"|"continue"|"cancel", "answers": [{ "fieldKey": "...", "value": "...", "reasoning": "..." }], "learnedFacts": [{ "key": "...", "value": "..." }] }',
    ].join('\n');

    const userPrompt = [
      `Portal: ${job.portal} | Oferta: ${job.title} @ ${job.company ?? 'Empresa'}`,
      `Candidato: ${candidate.profile.fullName}`,
      '',
      '=== CAMPOS PENDIENTES ===',
      JSON.stringify(pendingFields, null, 2),
      '',
      '=== RESPUESTA DEL USUARIO EN TELEGRAM ===',
      userReply,
    ].join('\n');

    const parsed = await this.llm.completeJson(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      HumanReplyInterpretationSchema,
      { temperature: 0.1, maxTokens: 2048 },
    );

    const fieldMap = new Map(pendingFields.map((field) => [field.fieldKey, field]));
    const answers: FormAnswer[] = [];

    for (const item of parsed.answers) {
      const field = fieldMap.get(item.fieldKey);
      if (!field) continue;

      let resolvedValue = item.value.trim();
      if (field.options?.length && !field.options.includes(resolvedValue)) {
        const matchedOption = field.options.find(
          (opt) => opt.toLowerCase() === resolvedValue.toLowerCase(),
        );
        if (matchedOption) {
          resolvedValue = matchedOption;
        }
      }

      answers.push({
        fieldKey: item.fieldKey,
        value: resolvedValue,
        confidence: 'high',
        reasoning: item.reasoning || `Respondido por el usuario vía Telegram ("${userReply}").`,
        source: 'human',
      });
    }

    return {
      action: parsed.action,
      answers,
      learnedFacts: parsed.learnedFacts,
    };
  }

  /** Guarda una respuesta confirmada por el usuario en el caché de preguntas (`answer_cache`). */
  saveLearnedAnswer(field: PortalFormField, value: string): void {
    const cacheKey = normalizeQuestionKey(field.label, field.type);
    this.storage.saveCachedAnswer(cacheKey, field.type, value, 'human');
  }
}
