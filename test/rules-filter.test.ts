/**
 * Test Unitario — RulesFilterService (multi-portal Computrabajo y Bumeran)
 *
 * Verifica la detección de portal por URL, extracción de IDs canónicos,
 * filtrado de títulos con límites de palabra Unicode, modalidad/ubicación e idioma.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { CandidateProfile } from '../src/common/config.schema.js';
import { RulesFilterService } from '../src/filter/rules-filter.service.js';

const MOCK_PROFILE: CandidateProfile = {
  fullName: 'Candidato Demo',
  email: 'demo@example.com',
  phone: '+54 11 0000-0000',
  city: 'Buenos Aires',
  country: 'Argentina',
  yearsOfExperienceTotal: 3,
  experienceByTech: { typescript: 3, node: 3 },
  englishLevel: 'Intermedio',
  salaryExpectations: {
    ARS: { min: 2000000, desired: 2400000, period: 'monthly' },
    USD: { min: 1200, desired: 1500, period: 'monthly' },
    EUR: { min: 1200, desired: 1500, period: 'monthly' },
  },
  noticePeriodDays: 0,
  workAuthorization: 'Argentina',
  willingToRelocate: false,
  preferredWorkModes: ['remote', 'hybrid'],
  allowedHybridLocations: ['buenos aires', 'caba', 'vicente lopez'],
  decisionRules: { mustMatch: [], dealBreakers: [], minAiScore: 65 },
  extraFaq: {},
};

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

  it('filtra títulos respetando límites de palabra y símbolos especiales', () => {
    const positives = ['javascript', 'fullstack', 'node'];
    const negatives = ['java', '.net', 'c#'];

    assert.equal(rules.evaluateTitle('Desarrollador JavaScript / Node', positives, negatives).accepted, true);
    assert.equal(rules.evaluateTitle('Desarrollador Java Senior', positives, negatives).accepted, false);
    assert.equal(rules.evaluateTitle('Fullstack .NET C#', positives, negatives).accepted, false);
  });

  it('filtra localmente por ubicación y modalidad antes de invocar a la IA', () => {
    assert.equal(
      rules.evaluateLocationAndMode('Full Stack', 'Córdoba (Híbrido)', MOCK_PROFILE).accepted,
      false,
    );
    assert.equal(
      rules.evaluateLocationAndMode('Full Stack', 'CABA (Híbrido)', MOCK_PROFILE).accepted,
      true,
    );
    assert.equal(
      rules.evaluateLocationAndMode('Full Stack', 'Argentina (Remoto)', MOCK_PROFILE).accepted,
      true,
    );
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
