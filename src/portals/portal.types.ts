import type { Page } from 'playwright';
import type { JobContext } from '../ai/job-evaluator.service.js';
import type { ApplyMode, PortalId } from '../common/config.schema.js';
import type { CandidateBundle } from '../common/config.service.js';

export type PortalAuthState = 'authenticated' | 'auth_required' | 'challenge';

export interface ScrapedPortalCard {
  portal: PortalId;
  portalJobId: string;
  url: string;
  title: string;
  company: string | null;
  location: string | null;
}

export interface ScrapedPortalDetail {
  portal: PortalId;
  portalJobId: string;
  url: string;
  title: string;
  company: string | null;
  location: string | null;
  description: string;
  alreadyApplied: boolean;
  canApply: boolean;
}

export interface PortalApplyResult {
  status: 'submitted' | 'already_applied' | 'paused_human' | 'cancelled' | 'failed';
  stepsCompleted: number;
  errorCode?: string;
  errorMessage?: string;
}

/**
 * Contrato común que debe implementar cada adaptador de portal (Computrabajo, Bumeran, etc.).
 * Permite sumar nuevos portales en el futuro sin modificar el orquestador ni el motor de IA.
 */
export interface JobPortalAdapter {
  readonly portal: PortalId;
  readonly displayName: string;
  readonly loginUrl: string;
  readonly homeUrl: string;

  /** Verifica si la sesión está activa, expiró o apareció un CAPTCHA/desafío. */
  checkAuthState(page: Page): Promise<PortalAuthState>;

  /** Detecta avisos de bloqueo suave o límite de postulaciones en el portal. */
  detectSoftBlock(page: Page): Promise<string | null>;

  /** Navega a una URL de búsqueda del portal esperando la carga inicial. */
  openSearchUrl(page: Page, url: string): Promise<void>;

  /** Hace scroll progresivo en el listado y extrae las tarjetas visibles de la página actual. */
  scrollAndExtractCards(page: Page): Promise<ScrapedPortalCard[]>;

  /** Abre una oferta específica y lee su descripción y disponibilidad de postulación. */
  openJobDetail(page: Page, card: ScrapedPortalCard): Promise<ScrapedPortalDetail>;

  /** Abre una URL directa de oferta (para `apply-url` y Telegram) sin pasar por el listado. */
  openDirectJobUrl(page: Page, rawUrl: string): Promise<ScrapedPortalDetail | null>;

  /** Avanza a la siguiente página de resultados; devuelve false si ya no hay más páginas. */
  goToNextPage(page: Page, currentPageNumber: number): Promise<boolean>;

  /** Ejecuta la postulación en la oferta abierta (1 clic o formulario con preguntas razonadas por IA). */
  applyToCurrentJob(
    page: Page,
    job: JobContext,
    candidate: CandidateBundle,
    mode: ApplyMode,
    runId: number | null,
  ): Promise<PortalApplyResult>;
}
