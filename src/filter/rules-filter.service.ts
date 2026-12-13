import { Injectable } from '@nestjs/common';
import type { CandidateProfile, PortalId } from '../common/config.schema.js';

export interface TitleEvaluation {
  accepted: boolean;
  reason: 'positive_match' | 'negative_match' | 'no_positive_match';
  matchedKeyword: string | null;
}

export interface LocationEvaluation {
  accepted: boolean;
  reason?: string;
}

export interface LanguageEvaluation {
  accepted: boolean;
  matchedTerm: string | null;
}

/**
 * Servicio de filtrado rápido local (0 tokens de IA).
 * - Detecta portal y extrae IDs canónicos de Computrabajo, Bumeran e Indeed.
 * - Filtra títulos con límites de palabra Unicode (soporta .net, c#, c++, ux/ui).
 * - Filtra ubicación/modalidad e idioma antes de invocar al modelo de IA.
 */
@Injectable()
export class RulesFilterService {
  /**
   * Detecta automáticamente el portal a partir de una URL.
   */
  detectPortalFromUrl(rawUrl: string): PortalId | null {
    try {
      const hostname = new URL(rawUrl).hostname.toLowerCase();
      if (hostname.includes('computrabajo.')) {
        return 'computrabajo';
      }
      if (hostname.includes('bumeran.')) {
        return 'bumeran';
      }
      if (hostname.includes('indeed.')) {
        return 'indeed';
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Extrae un identificador canónico de la oferta según el portal (Computrabajo, Bumeran o Indeed).
   */
  extractPortalJobId(portal: PortalId, rawUrl: string): string | null {
    try {
      const parsed = new URL(rawUrl);
      const pathname = parsed.pathname;

      if (portal === 'computrabajo') {
        // Computrabajo usa hashes/IDs hexadecimales al final del slug: /ofertas-de-trabajo/oferta-de-trabajo-de-...-A1B2C3D4E5F6
        const hashId =
          parsed.hash.match(/#([A-Fa-f0-9]{16,})/)?.[1] ??
          pathname.match(/-([A-Fa-f0-9]{16,})(?:\/)?$/)?.[1] ??
          pathname.match(/\/([A-Za-z0-9_-]{8,})(?:\.html)?$/)?.[1];
        return hashId ?? null;
      }

      if (portal === 'bumeran') {
        // Bumeran usa IDs numéricos al final del slug: /empleos/desarrollador-full-stack-1116543210.html
        const numericId =
          pathname.match(/-(\d{6,})(?:\.html)?$/)?.[1] ??
          pathname.match(/\/(\d{6,})(?:\.html)?$/)?.[1];
        return numericId ?? null;
      }

      if (portal === 'indeed') {
        // Indeed identifica cada oferta por el parámetro query `jk` o `vjk` (ej. /viewjob?jk=abc123def4567890)
        const queryJobKey = parsed.searchParams.get('jk') ?? parsed.searchParams.get('vjk');
        if (queryJobKey && /^[A-Za-z0-9_-]{8,}$/.test(queryJobKey)) {
          return queryJobKey;
        }
        const pathJobKey = pathname.match(/\/(?:viewjob|rc\/clk|pagead\/clk)\/([A-Za-z0-9_-]{8,})/i)?.[1];
        return pathJobKey ?? null;
      }

      return null;
    } catch {
      return null;
    }
  }

  /**
   * Normaliza la URL eliminando parámetros de tracking (utm, ref, etc.) para persistencia limpia.
   * En Indeed conserva el parámetro `jk` en formato canónico `/viewjob?jk=...` para que el enlace siga siendo válido.
   */
  cleanJobUrl(rawUrl: string): string {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.hostname.toLowerCase().includes('indeed.')) {
        const jobKey = parsed.searchParams.get('jk') ?? parsed.searchParams.get('vjk');
        if (jobKey && /^[A-Za-z0-9_-]{8,}$/.test(jobKey)) {
          return `${parsed.origin}/viewjob?jk=${encodeURIComponent(jobKey)}`;
        }
      }
      parsed.search = '';
      parsed.hash = '';
      return parsed.toString();
    } catch {
      return rawUrl.trim();
    }
  }

  /**
   * Colapsa espacios múltiples y saltos de línea para comparar títulos de forma uniforme.
   */
  normalizeTitle(rawTitle: string): string {
    return rawTitle.replace(/\s+/g, ' ').trim();
  }

  /**
   * Verifica coincidencia respetando límites de palabra Unicode (evita falsos positivos como "java" en "javascript").
   */
  private matchesWord(haystackLower: string, termLower: string): boolean {
    const escaped = termLower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const startsWithWord = /[\p{L}\p{N}_]/u.test(termLower[0] ?? '');
    const endsWithWord = /[\p{L}\p{N}_]/u.test(termLower[termLower.length - 1] ?? '');
    const prefix = startsWithWord ? '(?<![\\p{L}\\p{N}_])' : '(?<![\\p{L}\\p{N}])';
    const suffix = endsWithWord ? '(?![\\p{L}\\p{N}_])' : '(?![\\p{L}\\p{N}])';
    return new RegExp(`${prefix}${escaped}${suffix}`, 'iu').test(haystackLower);
  }

  /**
   * Evalúa el título contra palabras negativas (prioritarias) y positivas.
   */
  evaluateTitle(title: string, positives: string[], negatives: string[]): TitleEvaluation {
    const normalized = this.normalizeTitle(title).toLowerCase();

    for (const neg of negatives) {
      const cleanNeg = neg.trim().toLowerCase();
      if (cleanNeg && this.matchesWord(normalized, cleanNeg)) {
        return { accepted: false, reason: 'negative_match', matchedKeyword: cleanNeg };
      }
    }

    for (const pos of positives) {
      const cleanPos = pos.trim().toLowerCase();
      if (cleanPos && this.matchesWord(normalized, cleanPos)) {
        return { accepted: true, reason: 'positive_match', matchedKeyword: cleanPos };
      }
    }

    return { accepted: false, reason: 'no_positive_match', matchedKeyword: null };
  }

  /**
   * Filtra localmente modalidad presencial/híbrida fuera de las zonas permitidas sin gastar IA.
   */
  evaluateLocationAndMode(
    title: string,
    location: string | null | undefined,
    profile: CandidateProfile,
  ): LocationEvaluation {
    const combined = `${title} ${location ?? ''}`
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');

    const acceptsOnsite = profile.preferredWorkModes.includes('onsite');
    const acceptsHybrid = profile.preferredWorkModes.includes('hybrid');
    const isRemote = /\b(remoto|en remoto|remote|home office|teletrabajo)\b/.test(combined);
    const isOnsite = /\b(presencial|on-site|onsite)\b/.test(combined);
    const isHybrid = /\b(hibrido|hybrid)\b/.test(combined);

    if (isRemote && !isOnsite && !isHybrid) {
      return { accepted: true };
    }

    if (isOnsite && !acceptsOnsite && !isRemote) {
      return { accepted: false, reason: `Modalidad presencial (${location ?? title})` };
    }

    if (isHybrid && !acceptsHybrid) {
      return { accepted: false, reason: `Modalidad híbrida no aceptada (${location ?? title})` };
    }

    if (isHybrid && profile.allowedHybridLocations.length > 0) {
      const normalizedAllowed = profile.allowedHybridLocations.map((zone) =>
        zone
          .toLowerCase()
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, ''),
      );
      const isInAllowedZone = normalizedAllowed.some((zone) => combined.includes(zone));
      if (!isInAllowedZone) {
        return {
          accepted: false,
          reason: `Híbrido fuera de zonas permitidas (${location ?? title})`,
        };
      }
    }

    return { accepted: true };
  }

  /**
   * Descarta descripciones que contienen frases de idiomas excluidos.
   */
  evaluateLanguage(description: string, languageFilters: string[]): LanguageEvaluation {
    const lowerDesc = description.toLowerCase();
    for (const phrase of languageFilters) {
      const cleanPhrase = phrase.trim().toLowerCase();
      if (cleanPhrase && this.matchesWord(lowerDesc, cleanPhrase)) {
        return { accepted: false, matchedTerm: cleanPhrase };
      }
    }
    return { accepted: true, matchedTerm: null };
  }
}
