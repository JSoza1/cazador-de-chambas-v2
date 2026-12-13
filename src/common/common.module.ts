import { Global, Module } from '@nestjs/common';
import { ConfigService } from './config.service.js';
import { ConsoleLoggerService } from './logger.js';

/**
 * Módulo global de utilidades transversales (configuración Zod y logger sanitizado).
 */
@Global()
@Module({
  providers: [ConfigService, ConsoleLoggerService],
  exports: [ConfigService, ConsoleLoggerService],
})
export class CommonModule {}
