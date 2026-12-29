import { Inject, Injectable, Optional } from '@nestjs/common';
import { z } from 'zod';
import type { PortalId } from '../common/config.schema.js';
import type { CandidateBundle } from '../common/config.service.js';
import { StorageRepository } from '../storage/storage.repository.js';
import { LlmClient } from './llm.client.js';

export const JobEvaluationSchema = z.object({
  fit: z.boolean(),
  score: z.number().int().min(0).max(100),
  summary: z.string().min(5),
  matchedSkills: z.array(z.string()).default([]),
  missingRequirements: z.array(z.string()).default([]),
  dealBreakerTriggered: z.string().nullable().default(null),
});

export type JobEvaluation = z.infer<typeof JobEvaluationSchema>;

export interface JobContext {
  portal: PortalId;
  portalJobId: string;
  jobKey: string;
  title: string;
  company: string | null;
  location: string | null;
  description: string;
}

/**
 * Evalúa semánticamente una oferta de Computrabajo, Bumeran o Indeed contra el CV y el perfil del candidato.
 */
@Injectable()
export class JobEvaluatorService {
  constructor(
    @Inject(LlmClient) private readonly llm: LlmClient,
    @Optional() @Inject(StorageRepository) private readonly storage?: StorageRepository,
  ) {}

  /**
   * Envía el CV, el perfil estructurado y la descripción de la oferta al LLM
   * y aplica el umbral mínimo (`minAiScore`) junto con la verificación de deal-breakers.
   */
  async evaluate(job: JobContext, candidate: CandidateBundle): Promise<JobEvaluation> {
    const systemPrompt = [
      'Eres un selector técnico estricto que evalúa si una oferta laboral de Computrabajo, Bumeran o Indeed es compatible con el CV y las reglas de un candidato.',
      'REGLAS:',
      '0. FILTRO OBLIGATORIO DE RUBRO/ÁREA: Si el puesto NO pertenece al ámbito IT / tecnología / software / IA / automatizaciones / implementación de sistemas / soporte técnico IT / help desk (por ejemplo: producción audiovisual, edición de video, redes sociales/community manager, marketing, ventas/comercial, administración, RRHH, logística, diseño gráfico puro, mantenimiento industrial o electrónico no-IT), DEVOLVÉ OBLIGATORIAMENTE fit=false, score <= 20 y dealBreakerTriggered="Rol ajeno al rubro IT/software", aunque coincidan la ubicación, los años de experiencia o habilidades blandas (organización, comunicación, coordinación).',
      '0b. COINCIDENCIA REAL DE ESPECIALIDAD TÉCNICA: No descartes si al candidato le faltan solo 1 o 2 tecnologías secundarias o complementarias cuando cumple el núcleo del puesto. PERO si el núcleo técnico o la especialidad principal del puesto es completamente o casi completamente ajena al CV (ej. Administrador de Seguridad de Redes / Firewalls Palo Alto / Check Point / Fortinet, SAP, Salesforce, Cisco/Redes avanzadas, Mainframe, COBOL, etc.), DEVOLVÉ OBLIGATORIAMENTE fit=false, score <= 35 y aclaralo en dealBreakerTriggered. NO fuerces un puesto de otra especialidad IT como "Soporte IT / Help Desk" solo porque mencione "resolución de incidencias", "troubleshooting", "documentación" o "soporte".',
      '0c. PERMISO DE TRABAJO Y RESIDENCIA: El candidato reside en Argentina y NO tiene permiso de trabajo ni residencia en España, Unión Europea ni otros países. Si una oferta (incluso 100% remota) exige residencia/permiso de trabajo fuera de Argentina o es un contrato local extranjero (ej. convenio colectivo español, Seguridad Social española) sin modalidad contractor internacional, DEVOLVÉ OBLIGATORIAMENTE fit=false y aclaralo en dealBreakerTriggered.',
      '1. Analizá años de experiencia obligatorios, stack principal, nivel de inglés, modalidad (remoto/híbrido/presencial), ubicación y expectativas salariales.',
      '1b. JORNADA Y SALARIO PROPORCIONAL: el candidato acepta full-time, medio tiempo (part-time) y freelance/por horas. Las expectativas salariales del perfil (`min` / `desired`) son referencia full-time mensual (~160 hs/mes). Si la oferta es medio tiempo (part-time, ~20 hs/sem), escalá proporcionalmente al 50% del mínimo; si es por hora, multiplicá por ~160 hs equivalentes (o su proporción). Si no menciona salario, no penalices.',
      '2. Si la oferta (tanto en el TÍTULO como en la DESCRIPCIÓN) viola algún dealBreaker del candidato (ej. título o requisito con "inglés avanzado"/"bilingüe"/"fluido"/"C1", stack mayoritariamente ajeno, modalidad presencial/híbrida fuera de sus zonas permitidas), devolvé fit=false y explicá en dealBreakerTriggered.',
      '2b. ZONAS EXCLUIDAS (`excludedLocations`): si `excludedLocations` tiene ubicaciones y la oferta es PRESENCIAL o HÍBRIDA en cualquiera de esas zonas (aunque pertenezca a GBA o Buenos Aires), es un deal-breaker OBLIGATORIO: devolvé fit=false y aclaralo en dealBreakerTriggered. Si la oferta es 100% remota, nunca descartes por `excludedLocations`.',
      '3. Sé realista pero justo: no descartes por tecnologías "deseables/nice to have" si cumple el núcleo del puesto.',
      '4. Sé directo y conciso: no hagas análisis extensos antes del JSON. Respondé ÚNICAMENTE con JSON válido con esta estructura exacta:',
      '{',
      '  "fit": boolean,',
      '  "score": number (0 a 100),',
      '  "summary": "Resumen breve en español (1-2 frases)",',
      '  "matchedSkills": ["..."],',
      '  "missingRequirements": ["..."],',
      '  "dealBreakerTriggered": string | null',
      '}',
    ].join('\n');

    const learnedFacts = this.storage?.listCandidateFacts() ?? [];
    const learnedFactsBlock =
      learnedFacts.length > 0
        ? [
            '=== DATOS EXTRA APRENDIDOS DEL CANDIDATO (MEMORIA) ===',
            ...learnedFacts.map((fact) => `- ${fact.factKey}: ${fact.factValue}`),
            '',
          ]
        : [];

    const userPrompt = [
      '=== PERFIL DEL CANDIDATO ===',
      JSON.stringify(candidate.profile, null, 2),
      '',
      ...learnedFactsBlock,
      '=== CV DEL CANDIDATO ===',
      candidate.cvText.slice(0, 4500),
      '',
      '=== OFERTA A EVALUAR ===',
      `Portal: ${job.portal}`,
      `Título: ${job.title}`,
      `Empresa: ${job.company ?? 'Desconocida'}`,
      `Ubicación / Modalidad: ${job.location ?? 'No especificada'}`,
      '',
      'Descripción:',
      job.description.slice(0, 5000),
    ].join('\n');

    const result = await this.llm.completeJson(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      JobEvaluationSchema,
      { temperature: 0.15, maxTokens: 4500 },
    );

    const minScore = candidate.profile.decisionRules.minAiScore;
    return {
      ...result,
      fit: result.fit && result.score >= minScore && !result.dealBreakerTriggered,
    };
  }
}
