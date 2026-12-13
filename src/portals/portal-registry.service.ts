import { Inject, Injectable } from '@nestjs/common';
import type { PortalId } from '../common/config.schema.js';
import { AppError } from '../common/errors.js';
import { RulesFilterService } from '../filter/rules-filter.service.js';
import { BumeranAdapter } from './bumeran.adapter.js';
import { ComputrabajoAdapter } from './computrabajo.adapter.js';
import { IndeedAdapter } from './indeed.adapter.js';
import type { JobPortalAdapter } from './portal.types.js';

/**
 * Registro central de adaptadores de portales de empleo.
 * Resuelve el adaptador correspondiente por ID explícito o detectándolo desde una URL.
 */
@Injectable()
export class PortalRegistryService {
  private readonly adapters: Record<PortalId, JobPortalAdapter>;

  constructor(
    @Inject(ComputrabajoAdapter) computrabajo: ComputrabajoAdapter,
    @Inject(BumeranAdapter) bumeran: BumeranAdapter,
    @Inject(IndeedAdapter) indeed: IndeedAdapter,
    @Inject(RulesFilterService) private readonly rules: RulesFilterService,
  ) {
    this.adapters = {
      computrabajo,
      bumeran,
      indeed,
    };
  }

  /** Devuelve el adaptador correspondiente al portal indicado (`computrabajo`, `bumeran` o `indeed`). */
  getAdapter(portal: PortalId): JobPortalAdapter {
    return this.adapters[portal];
  }

  /** Lista todos los adaptadores registrados (útil para login secuencial en todos los portales). */
  listAdapters(): JobPortalAdapter[] {
    return Object.values(this.adapters);
  }

  /** Detecta el portal desde una URL arbitraria y devuelve su adaptador o lanza `PORTAL_UNSUPPORTED`. */
  resolveAdapterFromUrl(rawUrl: string): JobPortalAdapter {
    const portal = this.rules.detectPortalFromUrl(rawUrl);
    if (!portal) {
      throw new AppError(
        'PORTAL_UNSUPPORTED',
        `URL no soportada: "${rawUrl}". Por ahora solo se admiten enlaces de Computrabajo, Bumeran e Indeed.`,
      );
    }
    return this.adapters[portal];
  }
}
