import { Module } from '@nestjs/common';
import { AiModule } from '../ai/ai.module.js';
import { BrowserModule } from '../browser/browser.module.js';
import { FilterModule } from '../filter/filter.module.js';
import { PortalsModule } from '../portals/portals.module.js';
import { TelegramModule } from '../telegram/telegram.module.js';
import { OrchestratorService } from './orchestrator.service.js';

/**
 * Módulo orquestador que coordina el pipeline en cascada completo y las postulaciones por URL.
 */
@Module({
  imports: [AiModule, BrowserModule, FilterModule, PortalsModule, TelegramModule],
  providers: [OrchestratorService],
  exports: [OrchestratorService],
})
export class OrchestratorModule {}
