import { Module } from '@nestjs/common';
import { BrowserService } from './browser.service.js';

/**
 * Módulo de automatización de navegador (gestión de Chromium persistente y pausas humanas).
 */
@Module({
  providers: [BrowserService],
  exports: [BrowserService],
})
export class BrowserModule {}
