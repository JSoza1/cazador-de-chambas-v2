import { Global, Module } from '@nestjs/common';
import { SqliteService } from './sqlite.service.js';
import { StorageRepository } from './storage.repository.js';

/**
 * Módulo global de persistencia sobre SQLite nativo (`node:sqlite` en modo WAL).
 */
@Global()
@Module({
  providers: [SqliteService, StorageRepository],
  exports: [SqliteService, StorageRepository],
})
export class StorageModule {}
