import { Inject, Injectable } from '@nestjs/common';
import type { Page } from 'playwright';
import type { JobContext } from '../ai/job-evaluator.service.js';
import { BrowserService } from '../browser/browser.service.js';
import type { ApplyMode } from '../common/config.schema.js';
import type { CandidateBundle } from '../common/config.service.js';
import { toAppError } from '../common/errors.js';
import { ConsoleLoggerService } from '../common/logger.js';
import { RulesFilterService } from '../filter/rules-filter.service.js';
import { StorageRepository } from '../storage/storage.repository.js';
import { PortalFormFillerService } from './portal-form-filler.service.js';
import type {
  JobPortalAdapter,
  PortalApplyResult,
  PortalAuthState,
  ScrapedPortalCard,
  ScrapedPortalDetail,
} from './portal.types.js';

const BUMERAN_SELECTORS = {
  cardLink: 'a[href*="/empleos/"]',
  nextPage:
    'a[rel="next"], button[aria-label*="Siguiente"], a[aria-label*="Siguiente"], button:has-text("Siguiente"), a:has-text("Siguiente")',
  detailContainer:
    '[data-testid="job-description"], #ficha-detalle, main article, main',
  applyButton:
    'button:has-text("Postularme"), a:has-text("Postularme"), button:has-text("Postulación rápida"), a:has-text("Postulación rápida"), button:has-text("Postularse"), a:has-text("Postularse"), button[data-testid*="apply"], button:has-text("Postular")',
  submitFormButton:
    'button[type="submit"]:has-text("Postular"), button:has-text("Postulación rápida"), button:has-text("Enviar postulación"), button:has-text("Confirmar"), button:has-text("Enviar"), button[type="submit"]',
  appliedBadge:
    ':is(span, p, button):text-is("Postulado"), :is(span, p, button):text-is("¡Postulado!"), :is(span, p, button):text-is("Ya postulado"), :is(span, div, p):has-text("Ya te postulaste"), :is(span, div, p):has-text("Te postulaste"), :is(span, div, p):has-text("Postulación enviada")',
  questionModal: '[role="dialog"]:visible, [aria-modal="true"]:visible, form:visible',
} as const;

/**
 * Adaptador de portal para Bumeran (www.bumeran.com.ar y variantes regionales).
 * Implementa detección de sesión/CAPTCHA, extracción de tarjetas SPA, paginación, lectura de detalle
 * y postulación directa o con preguntas/salario pretendido razonadas por IA.
 */
@Injectable()
export class BumeranAdapter implements JobPortalAdapter {
  public readonly portal = 'bumeran' as const;
  public readonly displayName = 'Bumeran';
  public readonly loginUrl = 'https://www.bumeran.com.ar/';
  public readonly homeUrl = 'https://www.bumeran.com.ar/';

  constructor(
    @Inject(BrowserService) private readonly browser: BrowserService,
    @Inject(RulesFilterService) private readonly rules: RulesFilterService,
    @Inject(PortalFormFillerService) private readonly formFiller: PortalFormFillerService,
    @Inject(StorageRepository) private readonly storage: StorageRepository,
    @Inject(ConsoleLoggerService) private readonly logger: ConsoleLoggerService,
  ) {}

  /** Verifica si hay desafío Cloudflare/CAPTCHA, redirección a login o sesión activa en Bumeran. */
  async checkAuthState(page: Page): Promise<PortalAuthState> {
    const currentUrl = page.url().toLowerCase();
    const pageTitle = ((await page.title().catch(() => '')) || '').toLowerCase();
    const bodyText = ((await page.locator('body').innerText({ timeout: 3000 }).catch(() => '')) || '').toLowerCase();

    const hasChallengeDom =
      (await page
        .locator('input[name="cf-turnstile-response"], iframe[src*="challenges.cloudflare.com"], iframe[title="reCAPTCHA"]')
        .first()
        .isVisible()
        .catch(() => false)) ||
      (await page.locator('input[name="cf-turnstile-response"]').count().catch(() => 0)) > 0;
    const isChallengeTitle = /^(un momento|just a moment|attention required)/i.test(pageTitle.trim());

    if (
      hasChallengeDom ||
      isChallengeTitle ||
      /verificación adicional requerida|verificacion adicional requerida|verify you are human|verifica que eres humano|verifique que es un ser humano|cloudflare ray id|tu id de ray/.test(
        bodyText,
      ) ||
      currentUrl.includes('challenge') ||
      currentUrl.includes('__cf_chl')
    ) {
      return 'challenge';
    }

    if (currentUrl.includes('/login') || currentUrl.includes('/ingresar')) {
      return 'auth_required';
    }

    const cookies = await page.context().cookies('https://www.bumeran.com.ar').catch(() => []);
    const hasSessionCookie = cookies.some(
      (cookie) => /token|session|auth|jwt|bumeran|user/i.test(cookie.name) && cookie.value.length > 10,
    );
    const loginBtnVisible = await page
      .locator('a:has-text("Ingresar"), button:has-text("Ingresar"), a[href*="/login"]')
      .first()
      .isVisible()
      .catch(() => false);

    if (loginBtnVisible && !hasSessionCookie) {
      return 'auth_required';
    }
    return hasSessionCookie || !loginBtnVisible ? 'authenticated' : 'auth_required';
  }

  /** Detecta avisos de bloqueo temporal o límite de postulaciones en el texto visible. */
  async detectSoftBlock(page: Page): Promise<string | null> {
    const text = ((await page.locator('body').innerText({ timeout: 2500 }).catch(() => '')) || '').toLowerCase();
    if (/demasiadas solicitudes|too many requests|acceso bloqueado|límite de postulaciones/.test(text)) {
      return 'Bumeran mostró un aviso de límite temporal o bloqueo suave.';
    }
    return null;
  }

  /** Navega a una URL de búsqueda de Bumeran esperando el render inicial de la SPA. */
  async openSearchUrl(page: Page, url: string): Promise<void> {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await this.browser.humanDelay(2000, 3200);
  }

  /** Hace scroll en el listado SPA de Bumeran y extrae las tarjetas de empleo deduplicadas por ID. */
  async scrollAndExtractCards(page: Page): Promise<ScrapedPortalCard[]> {
    for (let step = 0; step < 5; step++) {
      await page.evaluate(() => window.scrollBy(0, 750)).catch(() => {});
      await this.browser.humanDelay(350, 650);
    }
    await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});

    const rawCards = await page.evaluate((linkSel) => {
      const links = Array.from(document.querySelectorAll<HTMLAnchorElement>(linkSel));
      return links
        .filter((linkEl) => /-\d{6,}\.html/i.test(linkEl.pathname))
        .map((linkEl) => {
          const cardContainer =
            (linkEl.closest('article, [id*="aviso"], div') as HTMLElement | null) ?? linkEl;
          const lines = (cardContainer.innerText || linkEl.innerText || '')
            .split('\n')
            .map((line) => line.trim())
            .filter(Boolean);
          const headingEl = cardContainer.querySelector<HTMLElement>('h2, h3');
          const title = (headingEl?.innerText || lines[0] || linkEl.innerText || '').trim();
          const locationLine =
            lines.find((line) =>
              /(remoto|híbrido|hibrido|presencial|buenos aires|caba|argentina|córdoba|rosario|mendoza)/i.test(
                line,
              ),
            ) ?? lines[2] ?? null;
          return {
            href: linkEl.href,
            title,
            company: lines[1] && lines[1] !== title ? lines[1] : null,
            location: locationLine,
          };
        });
    }, BUMERAN_SELECTORS.cardLink);

    const seenIds = new Set<string>();
    const results: ScrapedPortalCard[] = [];

    for (const rawCard of rawCards) {
      const portalJobId = this.rules.extractPortalJobId('bumeran', rawCard.href);
      if (!portalJobId || seenIds.has(portalJobId)) continue;
      const cleanTitle = this.rules.normalizeTitle(rawCard.title);
      if (cleanTitle.length < 3) continue;

      seenIds.add(portalJobId);
      results.push({
        portal: 'bumeran',
        portalJobId,
        url: this.rules.cleanJobUrl(rawCard.href),
        title: cleanTitle,
        company: rawCard.company,
        location: rawCard.location,
      });
    }

    return results;
  }

  /** Abre el detalle de una oferta de Bumeran para leer la descripción y comprobar si ya se postuló. */
  async openJobDetail(page: Page, card: ScrapedPortalCard): Promise<ScrapedPortalDetail> {
    await page.goto(card.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await this.browser.humanDelay(1600, 2600);
    return this.extractCurrentDetail(page, card.portalJobId, card.url, card.title, card.company, card.location);
  }

  /** Abre directamente una URL de oferta de Bumeran para postulación puntual (`apply-url`). */
  async openDirectJobUrl(page: Page, rawUrl: string): Promise<ScrapedPortalDetail | null> {
    const portalJobId = this.rules.extractPortalJobId('bumeran', rawUrl);
    if (!portalJobId) return null;
    const cleanUrl = this.rules.cleanJobUrl(rawUrl);
    await page.goto(cleanUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await this.browser.humanDelay(1800, 2800);
    return this.extractCurrentDetail(page, portalJobId, cleanUrl, null, null, null);
  }

  /** Avanza a la página siguiente comparando la firma de enlaces visibles para soportar paginación SPA. */
  async goToNextPage(page: Page, _currentPageNumber: number): Promise<boolean> {
    const nextBtn = page.locator(BUMERAN_SELECTORS.nextPage).first();
    const visible = await nextBtn.isVisible().catch(() => false);
    if (!visible) return false;

    const isDisabled = await nextBtn.isDisabled().catch(() => false);
    if (isDisabled) return false;

    const beforeSignature = await page
      .locator(BUMERAN_SELECTORS.cardLink)
      .evaluateAll((els) => els.slice(0, 5).map((e) => (e as HTMLAnchorElement).href).join('|'))
      .catch(() => '');

    await nextBtn.scrollIntoViewIfNeeded().catch(() => {});
    await this.browser.humanDelay(400, 900);
    await nextBtn.click().catch(() => {});
    await this.browser.humanDelay(2000, 3200);

    const afterSignature = await page
      .locator(BUMERAN_SELECTORS.cardLink)
      .evaluateAll((els) => els.slice(0, 5).map((e) => (e as HTMLAnchorElement).href).join('|'))
      .catch(() => '');

    return afterSignature.length > 0 && afterSignature !== beforeSignature;
  }

  /** Ejecuta la postulación en Bumeran (1 clic o completando salario pretendido y preguntas con IA). */
  async applyToCurrentJob(
    page: Page,
    job: JobContext,
    candidate: CandidateBundle,
    mode: ApplyMode,
    runId: number | null,
  ): Promise<PortalApplyResult> {
    const detailLocator = page.locator(BUMERAN_SELECTORS.detailContainer).first();
    const applyBtn = detailLocator.locator(BUMERAN_SELECTORS.applyButton).first();
    const hasApplyBtn =
      (await applyBtn.isVisible().catch(() => false)) ||
      (await page.locator(BUMERAN_SELECTORS.applyButton).first().isVisible().catch(() => false));
    const effectiveApplyBtn = (await applyBtn.isVisible().catch(() => false))
      ? applyBtn
      : page.locator(BUMERAN_SELECTORS.applyButton).first();

    if (!hasApplyBtn) {
      const alreadyApplied = await detailLocator
        .locator(BUMERAN_SELECTORS.appliedBadge)
        .first()
        .isVisible()
        .catch(() => false);
      if (alreadyApplied) {
        return { status: 'already_applied', stepsCompleted: 0 };
      }
      return {
        status: 'failed',
        stepsCompleted: 0,
        errorCode: 'APPLY_UNAVAILABLE',
        errorMessage: 'El botón "Postularme" no está visible en Bumeran.',
      };
    }

    const appId = this.storage.createApplication(job.jobKey, 'bumeran', runId, mode);
    let stepsCompleted = 0;

    try {
      await effectiveApplyBtn.scrollIntoViewIfNeeded().catch(() => {});
      await this.browser.humanDelay(500, 1100);
      await effectiveApplyBtn.click();
      await this.browser.humanDelay(1600, 2600);

      // Si Bumeran abrió modal de salario pretendido / preguntas del empleador, resolver con IA
      const modal = page.locator(BUMERAN_SELECTORS.questionModal).first();
      if (await modal.isVisible().catch(() => false)) {
        const earlyStop = await this.formFiller.fillAndResolveStep({
          page,
          container: modal,
          stepIndex: 1,
          job,
          candidate,
          applicationId: appId,
          mode,
        });
        if (earlyStop) return earlyStop;

        if (mode === 'fill-and-pause') {
          const approved = await this.formFiller.confirmBeforeSubmit(job);
          if (!approved) {
            this.storage.updateApplication(appId, 'cancelled', 1);
            this.storage.updateJobStatus(job.jobKey, 'skipped', 'human');
            return { status: 'cancelled', stepsCompleted: 1 };
          }
        }

        const submitBtn = modal.locator(BUMERAN_SELECTORS.submitFormButton).first();
        if (await submitBtn.isVisible().catch(() => false)) {
          await submitBtn.scrollIntoViewIfNeeded().catch(() => {});
          await this.browser.humanDelay(400, 900);
          await submitBtn.click();
          await this.browser.humanDelay(1800, 2800);
        }
        stepsCompleted = 1;
      }

      const confirmed = await page
        .locator(BUMERAN_SELECTORS.appliedBadge)
        .first()
        .isVisible()
        .catch(() => false);

      stepsCompleted = Math.max(1, stepsCompleted);
      this.storage.updateApplication(appId, 'submitted', stepsCompleted);
      this.storage.updateJobStatus(job.jobKey, 'applied');
      this.logger.success(
        'Bumeran',
        `Postulación ENVIADA${confirmed ? ' (confirmada)' : ''}: "${job.title}" (${job.company ?? 'Empresa'})`,
      );
      return { status: 'submitted', stepsCompleted };
    } catch (error) {
      const appErr = toAppError(error, 'APPLY_VALIDATION_ERROR');
      this.logger.error('Bumeran', appErr.message, appErr.code);
      this.storage.updateApplication(appId, 'failed', stepsCompleted, {
        code: appErr.code,
        message: appErr.message,
      });
      this.storage.updateJobStatus(job.jobKey, 'apply_failed');
      return {
        status: 'failed',
        stepsCompleted,
        errorCode: appErr.code,
        errorMessage: appErr.message,
      };
    }
  }

  /** Extrae título, descripción (con reintentos breves para SPA) y estado del botón de postulación. */
  private async extractCurrentDetail(
    page: Page,
    portalJobId: string,
    url: string,
    fallbackTitle: string | null,
    fallbackCompany: string | null,
    fallbackLocation: string | null,
  ): Promise<ScrapedPortalDetail> {
    let description = '';
    const detailLocator = page.locator(BUMERAN_SELECTORS.detailContainer).first();
    for (let attempt = 0; attempt < 6; attempt++) {
      description = (await detailLocator.innerText({ timeout: 2000 }).catch(() => '')).trim();
      if (description.length >= 80) break;
      await this.browser.humanDelay(450, 700);
    }

    const headingTitle = (
      await page.locator('h1').first().innerText({ timeout: 2000 }).catch(() => '')
    ).trim();

    const hasApplyButton =
      (await detailLocator.locator(BUMERAN_SELECTORS.applyButton).first().isVisible().catch(() => false)) ||
      (await page.locator(BUMERAN_SELECTORS.applyButton).first().isVisible().catch(() => false));
    const alreadyApplied =
      !hasApplyButton &&
      (await detailLocator
        .locator(BUMERAN_SELECTORS.appliedBadge)
        .first()
        .isVisible()
        .catch(() => false));
    const canApply = !alreadyApplied && hasApplyButton;

    return {
      portal: 'bumeran',
      portalJobId,
      url,
      title: this.rules.normalizeTitle(headingTitle || fallbackTitle || 'Oferta Bumeran'),
      company: fallbackCompany,
      location: fallbackLocation,
      description,
      alreadyApplied,
      canApply,
    };
  }
}
