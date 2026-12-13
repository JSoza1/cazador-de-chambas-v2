import { Module } from '@nestjs/common';
import { AiModule } from '../ai/ai.module.js';
import { BrowserModule } from '../browser/browser.module.js';
import { FilterModule } from '../filter/filter.module.js';
import { TelegramModule } from '../telegram/telegram.module.js';
import { BumeranAdapter } from './bumeran.adapter.js';
import { ComputrabajoAdapter } from './computrabajo.adapter.js';
import { IndeedAdapter } from './indeed.adapter.js';
import { PortalFormFillerService } from './portal-form-filler.service.js';
import { PortalRegistryService } from './portal-registry.service.js';

/**
 * Módulo multi-portal: registra los adaptadores de Computrabajo, Bumeran e Indeed
 * junto con el rellenador dinámico de preguntas de postulación.
 */
@Module({
  imports: [AiModule, BrowserModule, FilterModule, TelegramModule],
  providers: [
    PortalFormFillerService,
    ComputrabajoAdapter,
    BumeranAdapter,
    IndeedAdapter,
    PortalRegistryService,
  ],
  exports: [PortalRegistryService, PortalFormFillerService],
})
export class PortalsModule {}
