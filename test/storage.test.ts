/**
 * Test de Integración — StorageRepository multi-portal (SQLite nativo :memory:)
 *
 * Verifica la deduplicación por clave compuesta `portal:id`, la protección de ofertas
 * ya postuladas o revisadas por humano, caché de respuestas y conteo diario.
 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigService } from '../src/common/config.service.js';
import { SqliteService } from '../src/storage/sqlite.service.js';
import { buildJobKey, StorageRepository } from '../src/storage/storage.repository.js';

describe('StorageRepository Multi-Portal (node:sqlite in-memory)', () => {
  const config = new ConfigService(process.cwd(), {
    LLM_BASE_URL: 'https://integrate.api.nvidia.com/v1',
    LLM_API_KEY: 'nvapi-test',
  });
  const sqlite = new SqliteService(config, ':memory:');
  const storage = new StorageRepository(sqlite);

  after(() => {
    sqlite.onApplicationShutdown();
  });

  it('separa el mismo ID numérico entre Computrabajo y Bumeran sin colisiones', () => {
    const ct = storage.upsertJob({
      portal: 'computrabajo',
      portalJobId: '999001',
      url: 'https://ar.computrabajo.com/ofertas-de-trabajo/dev-999001',
      title: 'Dev Computrabajo',
      status: 'new',
    });
    const bum = storage.upsertJob({
      portal: 'bumeran',
      portalJobId: '999001',
      url: 'https://www.bumeran.com.ar/empleos/dev-999001.html',
      title: 'Dev Bumeran',
      status: 'new',
    });

    assert.equal(ct.jobKey, 'computrabajo:999001');
    assert.equal(bum.jobKey, 'bumeran:999001');
    assert.equal(ct.isNew, true);
    assert.equal(bum.isNew, true);

    const stats = storage.getStats();
    assert.equal(stats.jobsByPortal.computrabajo, 1);
    assert.equal(stats.jobsByPortal.bumeran, 1);
  });

  it('nunca sobrescribe estado applied ni revisado por humano y cuenta postulaciones del día', () => {
    const key = buildJobKey('bumeran', '111222333');
    storage.upsertJob({
      portal: 'bumeran',
      portalJobId: '111222333',
      url: 'https://www.bumeran.com.ar/empleos/fullstack-111222333.html',
      title: 'Fullstack',
      status: 'applied',
    });
    storage.upsertJob({
      portal: 'bumeran',
      portalJobId: '111222333',
      url: 'https://www.bumeran.com.ar/empleos/fullstack-111222333.html',
      title: 'Fullstack',
      status: 'rejected_title',
    });

    const stored = storage.findJobByKey(key);
    assert.equal(stored?.status, 'applied');

    const runId = storage.startRun('auto-submit');
    const appId = storage.createApplication(key, 'bumeran', runId, 'auto-submit');
    storage.updateApplication(appId, 'submitted', 1);
    assert.equal(storage.countApplicationsToday(), 1);

    storage.saveCachedAnswer('number::remuneracion pretendida', 'number', '2400000', 'human');
    assert.equal(storage.getCachedAnswer('number::remuneracion pretendida')?.answer_value, '2400000');
  });
});
