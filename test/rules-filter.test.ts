/**
 * Test Unitario — RulesFilterService (multi-portal Computrabajo, Bumeran e Indeed)
 *
 * Verifica la detección de portal por URL, extracción de IDs canónicos y filtro de idioma.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { RulesFilterService } from '../src/filter/rules-filter.service.js';

describe('RulesFilterService (Multi-Portal)', () => {
  const rules = new RulesFilterService();

  it('detecta portal y extrae IDs canónicos de Computrabajo, Bumeran e Indeed', () => {
    const ctUrl =
      'https://ar.computrabajo.com/ofertas-de-trabajo/oferta-de-trabajo-de-desarrollador-fullstack-A1B2C3D4E5F60718?utm_source=test';
    const bumeranUrl =
      'https://www.bumeran.com.ar/empleos/desarrollador-full-stack-node-react-1116543210.html?ref=home';
    const indeedUrl =
      'https://ar.indeed.com/viewjob?jk=a1b2c3d4e5f67890&from=serp&vjs=3';
    const indeedVjkUrl =
      'https://ar.indeed.com/jobs?q=desarrollador&vjk=9988776655443322';

    assert.equal(rules.detectPortalFromUrl(ctUrl), 'computrabajo');
    assert.equal(rules.extractPortalJobId('computrabajo', ctUrl), 'A1B2C3D4E5F60718');

    assert.equal(rules.detectPortalFromUrl(bumeranUrl), 'bumeran');
    assert.equal(rules.extractPortalJobId('bumeran', bumeranUrl), '1116543210');

    assert.equal(rules.detectPortalFromUrl(indeedUrl), 'indeed');
    assert.equal(rules.extractPortalJobId('indeed', indeedUrl), 'a1b2c3d4e5f67890');
    assert.equal(rules.cleanJobUrl(indeedUrl), 'https://ar.indeed.com/viewjob?jk=a1b2c3d4e5f67890');

    assert.equal(rules.extractPortalJobId('indeed', indeedVjkUrl), '9988776655443322');
    assert.equal(rules.cleanJobUrl(indeedVjkUrl), 'https://ar.indeed.com/viewjob?jk=9988776655443322');

    assert.equal(rules.detectPortalFromUrl('https://www.example.com/jobs/123'), null);
  });

  it('detecta idioma bloqueado en la descripción', () => {
    const langRes = rules.evaluateLanguage('We are looking for a Senior Engineer.', [
      'we are looking for',
      'nossa equipe',
    ]);
    assert.equal(langRes.accepted, false);
    assert.equal(langRes.matchedTerm, 'we are looking for');
  });
});
