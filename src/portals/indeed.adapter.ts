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

const INDEED_SELECTORS = {
  cardContainer: '.job_seen_beacon, [data-testid="slider_item"]',
  cardLink: 'a.jcs-JobTitle, a[data-jk], h2.jobTitle a[href]',
  nextPage:
    'a[data-testid="pagination-page-next"], a[aria-label="Página siguiente"], a[aria-label="Next Page"]',
  /**
   * Indeed Argentina renderiza el panel derecho con React Native Web (`rnvj-content-layer`):
   * `.simple-job-description-html` / `[data-testid="viewjob-job-content"]`, manteniendo
   * `#jobDescriptionText` como respaldo para vistas clásicas `/viewjob`.
   */
  detailContainer:
    '.simple-job-description-html, [data-testid="viewjob-job-content"], #jobDescriptionText, .jobsearch-JobComponent-description, [data-testid="jobDescriptionText"]',
  detailTitle:
    'h5[data-testid="vj-job-title"], [data-testid="vj-job-title"], h1[data-testid="jobsearch-JobInfoHeader-title"], .jobsearch-JobInfoHeader-title',
  detailCompany:
    '[data-testid="company-info-metadata"] a, [data-testid="inlineHeader-companyName"], [data-company-name="true"]',
  detailLocation:
    '[data-testid="inlineHeader-companyLocation"], [data-testid="job-location"], [data-testid="company-info-metadata"]',
  /** Botón/enlace de postulación nativa dentro de Indeed (SmartApply). Nunca matchea enlaces externos. */
  applyButton:
    'a[data-testid="viewjob-indeed-apply"], #indeedApplyButton, button[id*="indeedApply"], a:has-text("Postularse mediante Indeed"), button:has-text("Postularse mediante Indeed"), button:has-text("Postularse ahora"), button:has-text("Apply now")',
  /** Botón que indica redirección externa a la web de la empresa (no se intenta automatizar). */
  externalApplyButton:
    'a:has-text("página de la empresa"), button:has-text("página de la empresa"), a:has-text("pagina de la empresa"), button:has-text("pagina de la empresa"), button:has-text("sitio web de la empresa"), a:has-text("sitio web de la empresa"), button:has-text("company site"), a:has-text("company site"), a[data-testid="indeedApplyButton-external"]',
  continueStepButton:
    'button[data-testid="continue-button"], button[class*="continueButton"], button:has-text("Continuar"), button:has-text("Continúa"), button:has-text("Siguiente"), button:has-text("Continue"), button:has-text("Revisar tu postulación"), button:has-text("Review your application"), [role="button"]:has-text("Continuar"), .ia-BasePage-footer button[type="submit"], .ia-BasePage-component button[type="submit"]',
  submitFormButton:
    'button[data-testid="submit-application-button"], button:has-text("Enviá tu postulación"), button:has-text("Enviar tu postulación"), button:has-text("Enviar postulación"), button:has-text("Submit your application"), button[data-testid="submit-button"]',
  appliedBadge:
    ':is(span, div, p, h1, h2):has-text("Ya te postulaste"), :is(span, div, p, h1, h2):has-text("Postulación enviada"), :is(span, div, p, h1, h2):has-text("Se envió tu postulación"), :is(span, div, p):has-text("Applied")',
  accountMenu:
    'button#AccountMenu, [data-gnav-element-name="AccountMenu"], a[data-gnav-element-name="Myjobs"]',
  /** Selectores estándar de desafíos Cloudflare Turnstile o reCAPTCHA visual (checkbox/puzzle). */
  challengeDom:
    'iframe[src*="challenges.cloudflare.com"], iframe[src*="turnstile"], iframe[src*="recaptcha/api2/bframe"], iframe[title="reCAPTCHA"], input[name="cf-turnstile-response"], #challenge-running, #challenge-stage, .cf-turnstile',
  questionContainer:
    '.ia-BasePage-component:visible, .ia-BasePage-content:visible, main form:visible, [role="dialog"]:visible, [aria-modal="true"]:visible',
} as const;

const MAX_INDEED_APPLY_STEPS = 8;

/**
 * Pausas conservadoras específicas para Indeed (portal muy sensible a ráfagas rápidas).
 * Se aplican entre búsquedas, cambios de página y aperturas de detalle para mantener un ritmo humano lento.
 */
const INDEED_PACING_MS = {
  searchOpenMin: 12000,
  searchOpenMax: 16000,
  cardDetailMin: 9500,
  cardDetailMax: 13000,
  nextPageMin: 12000,
  nextPageMax: 16000,
} as const;

/**
 * Adaptador de portal para Indeed Argentina (https://ar.indeed.com/).
 *
 * Consideraciones de seguridad y estabilidad:
 * - Indeed aplica protección Cloudflare Turnstile estricta ("Verificación adicional requerida").
 * - Este adaptador NUNCA intenta resolver ni evadir CAPTCHAs: ante un desafío devuelve `challenge`
 *   para pausar limpiamente y dejar que el usuario lo resuelva manualmente en Chrome/noVNC.
 * - Si una oferta redirige al sitio externo de la empresa, se marca `canApply = false` para que
 *   el orquestador la notifique por Telegram como `external_fit` sin intentar automatizarla.
 */
@Injectable()
export class IndeedAdapter implements JobPortalAdapter {
  public readonly portal = 'indeed' as const;
  public readonly displayName = 'Indeed';
  public readonly loginUrl = 'https://ar.indeed.com/?from=gnav-homepage';
  public readonly homeUrl = 'https://ar.indeed.com/';

  constructor(
    @Inject(BrowserService) private readonly browser: BrowserService,
    @Inject(RulesFilterService) private readonly rules: RulesFilterService,
    @Inject(PortalFormFillerService) private readonly formFiller: PortalFormFillerService,
    @Inject(StorageRepository) private readonly storage: StorageRepository,
    @Inject(ConsoleLoggerService) private readonly logger: ConsoleLoggerService,
  ) {}

  /**
   * Verifica si apareció Cloudflare Turnstile / verificación humana, si pide login o si hay sesión activa.
   */
  async checkAuthState(page: Page): Promise<PortalAuthState> {
    const currentUrl = page.url().toLowerCase();
    const pageTitle = ((await page.title().catch(() => '')) || '').toLowerCase();
    const bodyText = (
      (await page.locator('body').innerText({ timeout: 3000 }).catch(() => '')) || ''
    ).toLowerCase();

    // 1. Detección instantánea por DOM (iframe de Cloudflare Turnstile / reCAPTCHA visual / inputs ocultos de desafío)
    const hasChallengeDom = await page
      .locator(INDEED_SELECTORS.challengeDom)
      .first()
      .isVisible()
      .catch(() => false);
    const hasTurnstileInput =
      (await page.locator('input[name="cf-turnstile-response"]').count().catch(() => 0)) > 0;

    // 2. Detección por título de pestaña, URL y frases específicas de desafío
    // (evitamos palabras sueltas como "cloudflare" o "un momento" en bodyText porque pueden aparecer en descripciones de empleos tech).
    const isChallengeTitle = /^(un momento|just a moment|attention required)/i.test(pageTitle.trim());
    const hasChallengeBodyPhrase =
      /verificación adicional requerida|verificacion adicional requerida|additional verification required|verifique que es un ser humano|verify you are human|tu id de ray|your ray id|cloudflare ray id|resolución de problemas de errores de cloudflare/.test(
        bodyText,
      );

    if (
      hasChallengeDom ||
      hasTurnstileInput ||
      isChallengeTitle ||
      hasChallengeBodyPhrase ||
      currentUrl.includes('challenge') ||
      currentUrl.includes('__cf_chl')
    ) {
      return 'challenge';
    }

    if (
      currentUrl.includes('secure.indeed.com/auth') ||
      currentUrl.includes('/account/login')
    ) {
      return 'auth_required';
    }

    const accountMenuVisible = await page
      .locator(INDEED_SELECTORS.accountMenu)
      .first()
      .isVisible()
      .catch(() => false);
    if (accountMenuVisible) {
      return 'authenticated';
    }

    const cookies = await page.context().cookies('https://ar.indeed.com').catch(() => []);
    const hasAccountCookie = cookies.some(
      (cookie) => /^(SHOE|SOCK|PPID|INDEED_AUTH)$/i.test(cookie.name) && cookie.value.length > 8,
    );

    const loginLinkVisible = await page
      .locator(
        'a:has-text("Iniciar sesión"), a:has-text("Sign in"), a[href*="secure.indeed.com/auth"]',
      )
      .first()
      .isVisible()
      .catch(() => false);

    if (loginLinkVisible && !hasAccountCookie) {
      return 'auth_required';
    }

    return hasAccountCookie || !loginLinkVisible ? 'authenticated' : 'auth_required';
  }

  /** Detecta avisos de bloqueo temporal, límite de solicitudes o desafío Cloudflare en Indeed. */
  async detectSoftBlock(page: Page): Promise<string | null> {
    const hasChallengeDom =
      (await page.locator(INDEED_SELECTORS.challengeDom).count().catch(() => 0)) > 0;
    const pageTitle = ((await page.title().catch(() => '')) || '').toLowerCase();
    const bodyText = (
      (await page.locator('body').innerText({ timeout: 2500 }).catch(() => '')) || ''
    ).toLowerCase();

    const isChallengeTitle = /^(un momento|just a moment|attention required)/i.test(pageTitle.trim());
    if (
      hasChallengeDom ||
      isChallengeTitle ||
      /verificación adicional requerida|verificacion adicional requerida|additional verification required|verifique que es un ser humano|verify you are human|tu id de ray|your ray id|cloudflare ray id/.test(
        bodyText,
      )
    ) {
      return 'Indeed mostró verificación adicional de Cloudflare (requiere resolución manual).';
    }
    if (
      /demasiadas solicitudes|too many requests|403 forbidden|tráfico inusual|unusual traffic/.test(
        `${pageTitle}\n${bodyText}`,
      )
    ) {
      return 'Indeed mostró un aviso de límite temporal o tráfico inusual.';
    }
    return null;
  }

  /** Navega a una URL de búsqueda de Indeed con pausa amplia (~12-16s) para evitar disparar límites de frecuencia. */
  async openSearchUrl(page: Page, url: string): Promise<void> {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await this.browser.humanDelay(INDEED_PACING_MS.searchOpenMin, INDEED_PACING_MS.searchOpenMax);
  }

  /** Hace scroll suave en el listado de Indeed y extrae las tarjetas deduplicadas por `jk`. */
  async scrollAndExtractCards(page: Page): Promise<ScrapedPortalCard[]> {
    for (let step = 0; step < 4; step++) {
      await page.evaluate(() => window.scrollBy(0, 700)).catch(() => {});
      await this.browser.humanDelay(450, 800);
    }
    await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});

    const rawCards = await page.evaluate(
      ({ containerSel, linkSel }) => {
        const containers = Array.from(document.querySelectorAll<HTMLElement>(containerSel));
        const seenElements = new Set<HTMLElement>();
        const extracted: Array<{
          href: string;
          dataJk: string | null;
          title: string;
          company: string | null;
          location: string | null;
        }> = [];

        for (const container of containers) {
          if (seenElements.has(container)) continue;
          seenElements.add(container);

          const linkEl = container.querySelector<HTMLAnchorElement>(linkSel);
          if (!linkEl) continue;

          const dataJk =
            linkEl.getAttribute('data-jk') ??
            container.getAttribute('data-jk') ??
            container.querySelector<HTMLElement>('[data-jk]')?.getAttribute('data-jk') ??
            null;

          const titleEl =
            linkEl.querySelector<HTMLElement>('span[title], span') ?? linkEl;
          const title = (titleEl.getAttribute('title') || titleEl.innerText || linkEl.innerText || '').trim();

          const companyEl = container.querySelector<HTMLElement>(
            '[data-testid="company-name"], .companyName',
          );
          const locationEl = container.querySelector<HTMLElement>(
            '[data-testid="text-location"], .companyLocation',
          );

          extracted.push({
            href: linkEl.href || '',
            dataJk,
            title,
            company: companyEl?.innerText?.trim() || null,
            location: locationEl?.innerText?.trim() || null,
          });
        }
        return extracted;
      },
      { containerSel: INDEED_SELECTORS.cardContainer, linkSel: INDEED_SELECTORS.cardLink },
    );

    const seenIds = new Set<string>();
    const results: ScrapedPortalCard[] = [];

    for (const rawCard of rawCards) {
      const portalJobId =
        rawCard.dataJk?.trim() ||
        (rawCard.href ? this.rules.extractPortalJobId('indeed', rawCard.href) : null);

      if (!portalJobId || seenIds.has(portalJobId)) continue;

      const cleanTitle = this.rules.normalizeTitle(rawCard.title);
      if (cleanTitle.length < 3) continue;

      const canonicalUrl = rawCard.href
        ? this.rules.cleanJobUrl(rawCard.href)
        : `https://ar.indeed.com/viewjob?jk=${encodeURIComponent(portalJobId)}`;

      seenIds.add(portalJobId);
      results.push({
        portal: 'indeed',
        portalJobId,
        url: canonicalUrl,
        title: cleanTitle,
        company: rawCard.company,
        location: rawCard.location,
      });
    }

    return results;
  }

  /**
   * Abre el detalle de una oferta de Indeed respetando una pausa amplia (~10-13s) por tarjeta.
   * Si la tarjeta está visible en el panel dividido del listado actual, hace clic directamente
   * sobre ella para evitar recargas completas innecesarias (menor fricción con Cloudflare).
   */
  async openJobDetail(page: Page, card: ScrapedPortalCard): Promise<ScrapedPortalDetail> {
    await this.browser.humanDelay(INDEED_PACING_MS.cardDetailMin, INDEED_PACING_MS.cardDetailMax);

    const splitPaneCard = page
      .locator(`a.jcs-JobTitle[data-jk="${card.portalJobId}"], a[data-jk="${card.portalJobId}"]`)
      .first();

    if (await splitPaneCard.isVisible().catch(() => false)) {
      await splitPaneCard.scrollIntoViewIfNeeded().catch(() => {});
      await this.browser.humanDelay(450, 900);
      await splitPaneCard.click().catch(() => {});
      await this.browser.humanDelay(2000, 3200);
    } else {
      await page.goto(card.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await this.browser.humanDelay(2200, 3400);
    }

    return this.extractCurrentDetail(
      page,
      card.portalJobId,
      card.url,
      card.title,
      card.company,
      card.location,
    );
  }

  /** Abre una URL directa de Indeed para postulación puntual (`apply-url`). */
  async openDirectJobUrl(page: Page, rawUrl: string): Promise<ScrapedPortalDetail | null> {
    const portalJobId = this.rules.extractPortalJobId('indeed', rawUrl);
    if (!portalJobId) return null;
    const cleanUrl = this.rules.cleanJobUrl(rawUrl);
    await page.goto(cleanUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await this.browser.humanDelay(2200, 3500);
    return this.extractCurrentDetail(page, portalJobId, cleanUrl, null, null, null);
  }

  /**
   * Avanza a la página siguiente de resultados en Indeed preservando los filtros originales
   * (`fromage`, `iafilter`) por si Indeed los omite en el enlace de paginación.
   */
  async goToNextPage(page: Page, _currentPageNumber: number): Promise<boolean> {
    const nextBtn = page.locator(INDEED_SELECTORS.nextPage).first();
    const visible = await nextBtn.isVisible().catch(() => false);
    if (!visible) return false;

    const currentParsed = new URL(page.url());
    const preservedFromage = currentParsed.searchParams.get('fromage');
    const preservedIaFilter = currentParsed.searchParams.get('iafilter');

    const beforeSignature = await page
      .locator(INDEED_SELECTORS.cardLink)
      .evaluateAll((els) =>
        els
          .slice(0, 5)
          .map((el) => el.getAttribute('data-jk') || (el as HTMLAnchorElement).href)
          .join('|'),
      )
      .catch(() => '');

    const rawNextHref = await nextBtn.getAttribute('href').catch(() => null);
    if (rawNextHref) {
      const nextUrl = new URL(rawNextHref, currentParsed.origin);
      if (preservedFromage && !nextUrl.searchParams.has('fromage')) {
        nextUrl.searchParams.set('fromage', preservedFromage);
      }
      if (preservedIaFilter && !nextUrl.searchParams.has('iafilter')) {
        nextUrl.searchParams.set('iafilter', preservedIaFilter);
      }
      await this.browser.humanDelay(1200, 2000);
      await page.goto(nextUrl.toString(), { waitUntil: 'domcontentloaded', timeout: 30000 });
      await this.browser.humanDelay(INDEED_PACING_MS.nextPageMin, INDEED_PACING_MS.nextPageMax);
    } else {
      await nextBtn.scrollIntoViewIfNeeded().catch(() => {});
      await this.browser.humanDelay(1200, 2000);
      await nextBtn.click().catch(() => {});
      await this.browser.humanDelay(INDEED_PACING_MS.nextPageMin, INDEED_PACING_MS.nextPageMax);
    }

    const afterSignature = await page
      .locator(INDEED_SELECTORS.cardLink)
      .evaluateAll((els) =>
        els
          .slice(0, 5)
          .map((el) => el.getAttribute('data-jk') || (el as HTMLAnchorElement).href)
          .join('|'),
      )
      .catch(() => '');

    return afterSignature.length > 0 && afterSignature !== beforeSignature;
  }

  /**
   * Ejecuta la postulación nativa de Indeed ("Postularse ahora") soportando múltiples pasos
   * con preguntas razonadas por IA. Si la oferta es externa, devuelve `APPLY_UNAVAILABLE`.
   */
  async applyToCurrentJob(
    page: Page,
    job: JobContext,
    candidate: CandidateBundle,
    mode: ApplyMode,
    runId: number | null,
  ): Promise<PortalApplyResult> {
    const alreadyApplied = await page
      .locator(INDEED_SELECTORS.appliedBadge)
      .first()
      .isVisible()
      .catch(() => false);
    if (alreadyApplied) {
      return { status: 'already_applied', stepsCompleted: 0 };
    }

    const isExternalRedirect = await page
      .locator(INDEED_SELECTORS.externalApplyButton)
      .first()
      .isVisible()
      .catch(() => false);
    if (isExternalRedirect) {
      return {
        status: 'failed',
        stepsCompleted: 0,
        errorCode: 'APPLY_UNAVAILABLE',
        errorMessage: 'Esta oferta de Indeed redirige al sitio web externo de la empresa.',
      };
    }

    const applyBtn = page.locator(INDEED_SELECTORS.applyButton).first();
    if (!(await applyBtn.isVisible().catch(() => false))) {
      return {
        status: 'failed',
        stepsCompleted: 0,
        errorCode: 'APPLY_UNAVAILABLE',
        errorMessage: 'El botón de postulación nativa de Indeed no está visible.',
      };
    }

    const appId = this.storage.createApplication(job.jobKey, 'indeed', runId, mode);
    let stepsCompleted = 0;
    let submittedClicked = false;
    let applyPage: Page = page;

    try {
      await applyBtn.scrollIntoViewIfNeeded().catch(() => {});
      await this.browser.humanDelay(600, 1200);

      // En Indeed Argentina, `a[data-testid="viewjob-indeed-apply"]` abre SmartApply en una nueva pestaña.
      const popupPromise = page
        .context()
        .waitForEvent('page', { timeout: 10000 })
        .catch(() => null);
      await applyBtn.click();
      const newTab = await popupPromise;
      if (newTab) {
        applyPage = newTab;
        await applyPage.waitForLoadState('domcontentloaded', { timeout: 25000 }).catch(() => {});
      }

      // Seguridad: si el botón abrió una web externa (fuera de indeed.com), nunca intentar automatizar ni marcar enviada.
      const openedHost = (() => {
        try {
          return new URL(applyPage.url()).hostname.toLowerCase();
        } catch {
          return '';
        }
      })();
      if (openedHost && !openedHost.includes('indeed.com')) {
        const externalMsg = `La postulación redirigió a un sitio externo (${openedHost}). Se omite automatización.`;
        this.logger.warn('Indeed', externalMsg);
        this.storage.updateApplication(appId, 'failed', 0, {
          code: 'APPLY_UNAVAILABLE',
          message: externalMsg,
        });
        this.storage.updateJobStatus(job.jobKey, 'external_fit');
        return {
          status: 'failed',
          stepsCompleted: 0,
          errorCode: 'APPLY_UNAVAILABLE',
          errorMessage: externalMsg,
        };
      }

      await this.waitForSmartApplyStepReady(applyPage);

      for (let stepIndex = 1; stepIndex <= MAX_INDEED_APPLY_STEPS; stepIndex++) {
        // Verificar si Indeed mostró confirmación de envío
        const confirmedNow =
          applyPage.url().toLowerCase().includes('post-apply') ||
          (await applyPage
            .locator(INDEED_SELECTORS.appliedBadge)
            .first()
            .isVisible()
            .catch(() => false));
        if (confirmedNow) {
          stepsCompleted = Math.max(1, stepsCompleted);
          this.storage.updateApplication(appId, 'submitted', stepsCompleted);
          this.storage.updateJobStatus(job.jobKey, 'applied');
          this.logger.success(
            'Indeed',
            `Postulación ENVIADA (confirmada): "${job.title}" (${job.company ?? 'Empresa'})`,
          );
          return { status: 'submitted', stepsCompleted };
        }

        // Si apareció un desafío Cloudflare/reCAPTCHA durante la postulación:
        // con visor activo (VNC/TTY) espera al usuario manteniendo la pestaña abierta; sin visor corta limpio.
        const currentAuth = await this.checkAuthState(applyPage);
        if (currentAuth === 'challenge') {
          const resolution = await this.formFiller.waitForChallengeIfInteractive(
            'Indeed',
            job.title,
          );
          if (resolution === 'cancelled') {
            this.storage.updateApplication(appId, 'cancelled', stepsCompleted);
            this.storage.updateJobStatus(job.jobKey, 'skipped', 'human');
            return { status: 'cancelled', stepsCompleted };
          }
          if (resolution === 'resolved' && (await this.checkAuthState(applyPage)) !== 'challenge') {
            continue;
          }
          this.storage.updateApplication(appId, 'paused_human', stepsCompleted, {
            code: 'PORTAL_CHALLENGE',
            message: 'Indeed solicitó verificación humana durante la postulación.',
          });
          return {
            status: 'paused_human',
            stepsCompleted,
            errorCode: 'PORTAL_CHALLENGE',
            errorMessage: 'Indeed solicitó verificación humana durante la postulación.',
          };
        }

        const lowerStepUrl = applyPage.url().toLowerCase();
        const isReviewStep = lowerStepUrl.includes('review-module');
        const isContactStep = lowerStepUrl.includes('contact-info-module');
        const isResumeStep =
          lowerStepUrl.includes('resume-module') || lowerStepUrl.includes('resume-selection');
        let skipFormFillerForStep = isReviewStep;

        // En contact-info-module Indeed suele pre-rellenar Nombre, Apellido y Teléfono; si ya están completos, avanzamos directo.
        if (isContactStep) {
          const hasEmptyRequiredInput = await applyPage
            .locator('.ia-BasePage-component input[required]:visible')
            .evaluateAll((inputs) =>
              inputs.some((el) => !(el as HTMLInputElement).value?.trim()),
            )
            .catch(() => false);
          if (!hasEmptyRequiredInput) {
            skipFormFillerForStep = true;
          }
        }

        // En resume-module, si ya hay un CV PDF cargado y seleccionado en la cuenta, no hace falta volver a subirlo.
        if (isResumeStep) {
          const hasExistingResume = await applyPage
            .locator(
              '[data-testid*="resume" i]:visible, .ia-Resume-card:visible, :is(div, span, p):has-text(".pdf"):visible',
            )
            .first()
            .isVisible()
            .catch(() => false);
          if (hasExistingResume) {
            skipFormFillerForStep = true;
          }
        }

        const formContainer = applyPage.locator(INDEED_SELECTORS.questionContainer).first();
        if (!skipFormFillerForStep && (await formContainer.isVisible().catch(() => false))) {
          const earlyStop = await this.formFiller.fillAndResolveStep({
            page: applyPage,
            container: formContainer,
            stepIndex,
            job,
            candidate,
            applicationId: appId,
            mode,
          });
          if (earlyStop) return earlyStop;
        }

        const submitBtn = applyPage
          .locator(INDEED_SELECTORS.submitFormButton)
          .locator('visible=true')
          .first();
        if (await submitBtn.isVisible().catch(() => false)) {
          // Si el botón final está deshabilitado (típico cuando aparece el checkbox "No soy un robot" de reCAPTCHA),
          // NO colgarse 30s intentando hacer clic: tratar como desafío humano (pausa si hay VNC, o corta limpio si no).
          if (await submitBtn.isDisabled().catch(() => false)) {
            const resolution = await this.formFiller.waitForChallengeIfInteractive(
              'Indeed',
              job.title,
            );
            if (resolution === 'cancelled') {
              this.storage.updateApplication(appId, 'cancelled', stepsCompleted);
              this.storage.updateJobStatus(job.jobKey, 'skipped', 'human');
              return { status: 'cancelled', stepsCompleted };
            }
            if (resolution === 'resolved' && !(await submitBtn.isDisabled().catch(() => true))) {
              // El usuario resolvió el reCAPTCHA y se habilitó el botón: continuamos al clic abajo
            } else {
              this.storage.updateApplication(appId, 'paused_human', stepsCompleted, {
                code: 'PORTAL_CHALLENGE',
                message: 'El botón "Enviá tu postulación" está deshabilitado por reCAPTCHA.',
              });
              return {
                status: 'paused_human',
                stepsCompleted,
                errorCode: 'PORTAL_CHALLENGE',
                errorMessage: 'El botón "Enviá tu postulación" está deshabilitado por reCAPTCHA.',
              };
            }
          }

          if (mode === 'fill-and-pause') {
            const approved = await this.formFiller.confirmBeforeSubmit(job);
            if (!approved) {
              this.storage.updateApplication(appId, 'cancelled', stepsCompleted);
              this.storage.updateJobStatus(job.jobKey, 'skipped', 'human');
              return { status: 'cancelled', stepsCompleted };
            }
          }
          await submitBtn.scrollIntoViewIfNeeded().catch(() => {});
          await this.browser.humanDelay(500, 1100);
          await submitBtn.click();
          submittedClicked = true;
          await this.waitForPostApplyConfirmation(applyPage);
          stepsCompleted = stepIndex;

          // Verificar que el reCAPTCHA invisible no haya escalado a un desafío visual tras el clic final
          const postSubmitAuth = await this.checkAuthState(applyPage);
          if (postSubmitAuth === 'challenge') {
            const resolution = await this.formFiller.waitForChallengeIfInteractive(
              'Indeed',
              job.title,
            );
            if (resolution === 'cancelled') {
              this.storage.updateApplication(appId, 'cancelled', stepsCompleted);
              this.storage.updateJobStatus(job.jobKey, 'skipped', 'human');
              return { status: 'cancelled', stepsCompleted };
            }
            if (
              resolution !== 'resolved' ||
              (await this.checkAuthState(applyPage)) === 'challenge'
            ) {
              this.storage.updateApplication(appId, 'paused_human', stepsCompleted, {
                code: 'PORTAL_CHALLENGE',
                message: 'Indeed solicitó verificación humana al enviar la postulación.',
              });
              return {
                status: 'paused_human',
                stepsCompleted,
                errorCode: 'PORTAL_CHALLENGE',
                errorMessage: 'Indeed solicitó verificación humana al enviar la postulación.',
              };
            }
            await this.waitForPostApplyConfirmation(applyPage);
          }
          break;
        }

        const continueBtn = applyPage
          .locator(INDEED_SELECTORS.continueStepButton)
          .locator('visible=true')
          .first();
        if (await continueBtn.isVisible().catch(() => false)) {
          await continueBtn.scrollIntoViewIfNeeded().catch(() => {});
          await this.browser.humanDelay(500, 1100);
          await continueBtn.click();
          stepsCompleted = stepIndex;
          await this.waitForSmartApplyStepReady(applyPage);
          continue;
        }

        break;
      }

      const confirmed =
        applyPage.url().toLowerCase().includes('post-apply') ||
        (await applyPage
          .locator(INDEED_SELECTORS.appliedBadge)
          .first()
          .isVisible()
          .catch(() => false));

      // Seguridad estricta: SOLO marcar como enviada si se vio realmente la pantalla final de confirmación (`/post-apply` o cartel).
      if (!confirmed) {
        const currentStepUrl = applyPage.url();
        const visibleButtons = await applyPage
          .locator('button:visible, [role="button"]:visible')
          .evaluateAll((els) =>
            els
              .map((el) => (el as HTMLElement).innerText?.replace(/\s+/g, ' ').trim())
              .filter(Boolean)
              .slice(0, 6),
          )
          .catch(() => []);
        const buttonsInfo =
          visibleButtons.length > 0 ? ` | botones visibles: [${visibleButtons.join(' | ')}]` : '';
        const reason = submittedClicked
          ? `Se tocó Enviar pero no apareció la pantalla final de confirmación (URL actual: ${currentStepUrl}${buttonsInfo}).`
          : `No se completó el envío en SmartApply (URL actual: ${currentStepUrl}${buttonsInfo}).`;
        this.logger.warn('Indeed', reason);
        this.storage.updateApplication(appId, 'failed', stepsCompleted, {
          code: 'APPLY_VALIDATION_ERROR',
          message: reason,
        });
        this.storage.updateJobStatus(job.jobKey, 'apply_failed');
        return {
          status: 'failed',
          stepsCompleted,
          errorCode: 'APPLY_VALIDATION_ERROR',
          errorMessage: reason,
        };
      }

      stepsCompleted = Math.max(1, stepsCompleted);
      this.storage.updateApplication(appId, 'submitted', stepsCompleted);
      this.storage.updateJobStatus(job.jobKey, 'applied');
      this.logger.success(
        'Indeed',
        `Postulación ENVIADA (confirmada): "${job.title}" (${job.company ?? 'Empresa'})`,
      );
      return { status: 'submitted', stepsCompleted };
    } catch (error) {
      const appErr = toAppError(error, 'APPLY_VALIDATION_ERROR');
      this.logger.error('Indeed', appErr.message, appErr.code);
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
    } finally {
      if (applyPage !== page && !applyPage.isClosed()) {
        await applyPage.close().catch(() => {});
      }
    }
  }

  /** Espera a que SmartApply renderice el paso actual (botón Continuar, Enviar o confirmación) hasta ~9s. */
  private async waitForSmartApplyStepReady(applyPage: Page): Promise<void> {
    await this.browser.humanDelay(1600, 2400);
    for (let attempt = 0; attempt < 14; attempt++) {
      const urlLower = applyPage.url().toLowerCase();
      if (urlLower.includes('post-apply')) return;

      const hasAction =
        (await applyPage
          .locator(INDEED_SELECTORS.submitFormButton)
          .locator('visible=true')
          .first()
          .isVisible()
          .catch(() => false)) ||
        (await applyPage
          .locator(INDEED_SELECTORS.continueStepButton)
          .locator('visible=true')
          .first()
          .isVisible()
          .catch(() => false)) ||
        (await applyPage
          .locator(INDEED_SELECTORS.appliedBadge)
          .locator('visible=true')
          .first()
          .isVisible()
          .catch(() => false)) ||
        (await this.checkAuthState(applyPage)) === 'challenge';

      if (hasAction) {
        await this.browser.humanDelay(400, 800);
        return;
      }
      await this.browser.humanDelay(450, 650);
    }
  }

  /** Espera hasta ~9s la redirección a `/post-apply` o el cartel de confirmación tras enviar. */
  private async waitForPostApplyConfirmation(applyPage: Page): Promise<void> {
    await this.browser.humanDelay(1800, 2600);
    for (let attempt = 0; attempt < 12; attempt++) {
      const confirmed =
        applyPage.url().toLowerCase().includes('post-apply') ||
        (await applyPage.locator(INDEED_SELECTORS.appliedBadge).first().isVisible().catch(() => false)) ||
        (await this.checkAuthState(applyPage)) === 'challenge';
      if (confirmed) return;
      await this.browser.humanDelay(500, 700);
    }
  }

  /** Extrae título, empresa, ubicación, descripción y disponibilidad de postulación nativa en Indeed. */
  private async extractCurrentDetail(
    page: Page,
    portalJobId: string,
    url: string,
    fallbackTitle: string | null,
    fallbackCompany: string | null,
    fallbackLocation: string | null,
  ): Promise<ScrapedPortalDetail> {
    let description = '';
    const detailLocator = page.locator(INDEED_SELECTORS.detailContainer).first();
    for (let attempt = 0; attempt < 6; attempt++) {
      description = (await detailLocator.innerText({ timeout: 2000 }).catch(() => '')).trim();
      if (description.length >= 80) break;
      await this.browser.humanDelay(450, 700);
    }

    const headingTitle = (
      await page.locator(INDEED_SELECTORS.detailTitle).first().innerText({ timeout: 2000 }).catch(() => '')
    ).trim();
    const detailCompany = (
      await page.locator(INDEED_SELECTORS.detailCompany).first().innerText({ timeout: 1500 }).catch(() => '')
    ).trim();
    const rawDetailLocation = (
      await page.locator(INDEED_SELECTORS.detailLocation).first().innerText({ timeout: 1500 }).catch(() => '')
    ).trim();
    const cleanedDetailLocation = rawDetailLocation
      ? rawDetailLocation
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line.length > 0 && line !== detailCompany)
          .pop() ?? ''
      : '';

    const alreadyApplied = await page
      .locator(INDEED_SELECTORS.appliedBadge)
      .first()
      .isVisible()
      .catch(() => false);
    const isExternalRedirect = await page
      .locator(INDEED_SELECTORS.externalApplyButton)
      .first()
      .isVisible()
      .catch(() => false);
    const hasNativeApply = await page
      .locator(INDEED_SELECTORS.applyButton)
      .first()
      .isVisible()
      .catch(() => false);

    return {
      portal: 'indeed',
      portalJobId,
      url,
      title: this.rules.normalizeTitle(headingTitle || fallbackTitle || 'Oferta Indeed'),
      company: detailCompany || fallbackCompany,
      location: fallbackLocation || cleanedDetailLocation || null,
      description,
      alreadyApplied,
      canApply: !alreadyApplied && !isExternalRedirect && hasNativeApply,
    };
  }
}
