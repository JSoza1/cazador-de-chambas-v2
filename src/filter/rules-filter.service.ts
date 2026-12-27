import { Injectable } from '@nestjs/common';
import type { PortalId } from '../common/config.schema.js';

export interface LanguageEvaluation {
  accepted: boolean;
  matchedTerm: string | null;
}

/**
 * Servicio de utilidades de URL y filtrado rápido local de idioma (0 tokens de IA).
 * - Detecta portal y extrae IDs canónicos de Computrabajo, Bumeran e Indeed.
 * - Descarta descripciones en idiomas excluidos antes de invocar al modelo de IA.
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
