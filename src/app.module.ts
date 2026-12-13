import { Module } from '@nestjs/common';
import { AiModule } from './ai/ai.module.js';
import { BrowserModule } from './browser/browser.module.js';
import { CommonModule } from './common/common.module.js';
import { FilterModule } from './filter/filter.module.js';
import { OrchestratorModule } from './orchestrator/orchestrator.module.js';
import { PortalsModule } from './portals/portals.module.js';
import { StorageModule } from './storage/storage.module.js';
import { TelegramModule } from './telegram/telegram.module.js';

/**
 * Módulo raíz de NestJS (standalone CLI, sin servidor HTTP).
 * Conecta todas las capas del agente: configuración, SQLite, filtros locales,
 * IA, navegador Chromium, Telegram, adaptadores multi-portal y orquestador.
 */
@Module({
  imports: [
    CommonModule,
    StorageModule,
    FilterModule,
    AiModule,
    BrowserModule,
    TelegramModule,
    PortalsModule,
    OrchestratorModule,
  ],
})
export class AppModule {}
