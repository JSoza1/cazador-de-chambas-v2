/**
 * Test de Integración / Smoke — NestJS AppModule DI bootstrap
 *
 * Verifica que todo el grafo de módulos y servicios standalone de NestJS 11
 * (incluyendo adaptadores de Computrabajo y Bumeran) se resuelve sin errores.
 */
import 'reflect-metadata';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module.js';
import { OrchestratorService } from '../src/orchestrator/orchestrator.service.js';
import { PortalRegistryService } from '../src/portals/portal-registry.service.js';

describe('NestJS AppModule DI bootstrap', () => {
  it('resuelve todos los módulos, servicios y adaptadores de portales sin errores', async () => {
    const app = await NestFactory.createApplicationContext(AppModule, { logger: false });
    try {
      const orchestrator = app.get(OrchestratorService);
      const registry = app.get(PortalRegistryService);

      assert.ok(orchestrator);
      assert.equal(registry.getAdapter('computrabajo').portal, 'computrabajo');
      assert.equal(registry.getAdapter('bumeran').portal, 'bumeran');
      assert.equal(registry.getAdapter('indeed').portal, 'indeed');
      assert.equal(
        registry.getAdapter('indeed').loginUrl,
        'https://ar.indeed.com/?from=gnav-homepage',
      );
    } finally {
      await app.close();
    }
  });
});
