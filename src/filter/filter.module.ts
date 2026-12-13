import { Module } from '@nestjs/common';
import { RulesFilterService } from './rules-filter.service.js';

/**
 * Módulo de filtrado rápido local (0 tokens de IA): detección de portal, título, ubicación e idioma.
 */
@Module({
  providers: [RulesFilterService],
  exports: [RulesFilterService],
})
export class FilterModule {}
