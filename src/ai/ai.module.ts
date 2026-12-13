import { Module } from '@nestjs/common';
import { FormReasonerService } from './form-reasoner.service.js';
import { JobEvaluatorService } from './job-evaluator.service.js';
import { LlmClient } from './llm.client.js';

/**
 * Módulo de inteligencia artificial (cliente OpenAI-compatible, evaluador de CV y razonador de formularios).
 */
@Module({
  providers: [LlmClient, JobEvaluatorService, FormReasonerService],
  exports: [LlmClient, JobEvaluatorService, FormReasonerService],
})
export class AiModule {}
