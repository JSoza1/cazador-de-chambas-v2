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

const CT_SELECTORS = {
  cards: 'article.box_offer, article[data-id], [data-testid="offer-card"]',
  cardLink: 'a.js-o-link, a[href*="/ofertas-de-trabajo/"]',
  nextPage:
    'span[title="Siguiente"], a[rel="next"], a[title="Siguiente"], button:has-text("Siguiente"), a:has-text("Siguiente")',
  detailContainer:
    'div[div_offer_detail], .box_detail, [data-testid="offer-detail"], main article, main',
  applyButton:
    'a:has-text("Postularme"), button:has-text("Postularme"), a[data-apply-btn], button[data-apply-btn], a:has-text("Aplicar")',
  submitFormButton:
    'button:has-text("Enviar mi CV"), a:has-text("Enviar mi CV"), button[type="submit"]:has-text("Postular"), button[type="submit"]:has-text("Enviar"), button:has-text("Finalizar"), button:has-text("Enviar postulación"), button:has-text("Continuar"), input[type="submit"]',
  appliedBadge:
    ':is(span, p, button, a):text-is("Postulado"), :is(span, p, button, a):text-is("¡Postulado!"), :is(span, p, button, a):text-is("Ya postulado"), :is(span, div, p, h1, h2, h3):has-text("Te postulaste correctamente"), :is(span, div, p, h1, h2, h3):has-text("Ya aplicaste a esta oferta"), :is(span, div, p, h1, h2, h3):has-text("Ya te postulaste"), :is(span, div, p, h1, h2, h3):has-text("Te has postulado"), :is(span, div, p, h1, h2, h3):has-text("Postulación enviada"), :is(span, div, p, h1, h2, h3):has-text("¡Enhorabuena!")',
  questionModal:
    '[role="dialog"]:visible, .popup:visible, .modal:visible, form[action*="postular"], form[action*="apply"]',
  inlineQuestionHeader:
    '[data-offers-grid-apply-container]:not(.hide) form[form-apply-kq], :is(h1, h2, h3, h4, p, div, span):has-text("Preguntas de selección")',
  inlineQuestionInput:
    'textarea#inputText:visible, textarea[answer-kq]:visible, input[placeholder*="Escribe tu respuesta" i]:visible, textarea[placeholder*="Escribe tu respuesta" i]:visible',
  sendCvButton:
    '[show-btn-apply]:not(.hide) a[data-apply-ac-kq], a[data-apply-ac-kq]:visible, button:has-text("Enviar mi CV"):visible, a:has-text("Enviar mi CV"):visible',
} as const;

/**
 * Adaptador de portal para Computrabajo (ar.computrabajo.com y variantes regionales).
 * Implementa detección de sesión/CAPTCHA, extracción de tarjetas, paginación, lectura de detalle
 * y postulación directa o con preguntas del empleador razonadas por IA.
 */
@Injectable()
export class ComputrabajoAdapter implements JobPortalAdapter {
  public readonly portal = 'computrabajo' as const;
  public readonly displayName = 'Computrabajo';
  public readonly loginUrl = 'https://ar.computrabajo.com/';
  public readonly homeUrl = 'https://ar.computrabajo.com/';

  constructor(
    @Inject(BrowserService) private readonly browser: BrowserService,
    @Inject(RulesFilterService) private readonly rules: RulesFilterService,
    @Inject(PortalFormFillerService) private readonly formFiller: PortalFormFillerService,
    @Inject(StorageRepository) private readonly storage: StorageRepository,
    @Inject(ConsoleLoggerService) private readonly logger: ConsoleLoggerService,
  ) {}

  /** Verifica si hay desafío Cloudflare/CAPTCHA, falta de sesión o cookie activa en Computrabajo. */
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

    if (currentUrl.includes('/acceso') || currentUrl.includes('/login')) {
      return 'auth_required';
    }

    // Verificar cookies de sesión del candidato en Computrabajo o ausencia de botón "Ingresar"
    const cookies = await page.context().cookies('https://ar.computrabajo.com').catch(() => []);
    const hasSessionCookie = cookies.some((cookie) =>
      /auth|session|user|token|ct_|asp\.net/i.test(cookie.name) && cookie.value.length > 10,
    );
    const loginLinkVisible = await page
      .locator('a:has-text("Ingresar"), a:has-text("Iniciar sesión"), a[href*="/Acceso"]')
      .first()
      .isVisible()
      .catch(() => false);

    if (loginLinkVisible && !hasSessionCookie) {
      return 'auth_required';
    }
    return hasSessionCookie || !loginLinkVisible ? 'authenticated' : 'auth_required';
  }

  /** Detecta avisos de límite temporal o demasiadas solicitudes en el cuerpo de la página. */
  async detectSoftBlock(page: Page): Promise<string | null> {
    const text = ((await page.locator('body').innerText({ timeout: 2500 }).catch(() => '')) || '').toLowerCase();
    if (/demasiadas solicitudes|too many requests|acceso bloqueado|límite de postulaciones/.test(text)) {
      return 'Computrabajo mostró un aviso de límite temporal o bloqueo suave.';
    }
    return null;
  }

  /** Navega a una URL de listado de Computrabajo esperando la carga inicial del DOM. */
  async openSearchUrl(page: Page, url: string): Promise<void> {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await this.browser.humanDelay(1800, 3000);
  }

  /** Realiza scroll progresivo y extrae las tarjetas visibles con ID, URL limpia, título, empresa y ubicación. */
  async scrollAndExtractCards(page: Page): Promise<ScrapedPortalCard[]> {
    // Scroll suave para activar carga diferida de tarjetas
    for (let step = 0; step < 4; step++) {
      await page.evaluate(() => window.scrollBy(0, 700)).catch(() => {});
      await this.browser.humanDelay(350, 650);
    }
    await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});

    const rawCards = await page.evaluate(
      ({ cardsSel, linkSel }) => {
        const cardElements = Array.from(document.querySelectorAll<HTMLElement>(cardsSel));
        if (cardElements.length > 0) {
          return cardElements.map((cardEl) => {
            const linkEl = cardEl.querySelector<HTMLAnchorElement>(linkSel);
            const lines = (cardEl.innerText || '')
              .split('\n')
              .map((line) => line.trim())
              .filter(Boolean);
            const title = (linkEl?.innerText || lines[0] || '').trim();
            const companyEl = cardEl.querySelector<HTMLElement>(
              'a[offer-grid-article-company-url], p.dIB a, .fc_base.t_ellipsis, p.fs16',
            );
            const locationEl = cardEl.querySelector<HTMLElement>(
              'p.fs13, span[class*="location"], .fc_aux',
            );
            return {
              idAttr: cardEl.getAttribute('data-id') || '',
              href: linkEl?.href || '',
              title,
              company: companyEl?.innerText?.trim() || lines[1] || null,
              location: locationEl?.innerText?.trim() || lines[2] || null,
            };
          });
        }

        // Fallback por enlaces directos de ofertas
        const links = Array.from(document.querySelectorAll<HTMLAnchorElement>(linkSel));
        return links.map((linkEl) => ({
          idAttr: linkEl.getAttribute('data-id') || '',
          href: linkEl.href || '',
          title: (linkEl.innerText || linkEl.textContent || '').trim(),
          company: null,
          location: null,
        }));
      },
      { cardsSel: CT_SELECTORS.cards, linkSel: CT_SELECTORS.cardLink },
    );

    const seenIds = new Set<string>();
    const results: ScrapedPortalCard[] = [];

    for (const rawCard of rawCards) {
      if (!rawCard.href) continue;
      const cleanTitle = this.rules.normalizeTitle(rawCard.title);
      if (cleanTitle.length < 3) continue;

      const portalJobId =
        rawCard.idAttr.trim() || this.rules.extractPortalJobId('computrabajo', rawCard.href);
      if (!portalJobId || seenIds.has(portalJobId)) continue;
      seenIds.add(portalJobId);

      results.push({
        portal: 'computrabajo',
        portalJobId,
        url: this.rules.cleanJobUrl(rawCard.href),
        title: cleanTitle,
        company: rawCard.company,
        location: rawCard.location,
      });
    }

    return results;
  }

  /** Abre la oferta desde una tarjeta del listado y extrae su descripción y estado de postulación. */
  async openJobDetail(page: Page, card: ScrapedPortalCard): Promise<ScrapedPortalDetail> {
    await page.goto(card.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await this.browser.humanDelay(1400, 2400);
    return this.extractCurrentDetail(page, card.portalJobId, card.url, card.title, card.company, card.location);
  }

  /** Abre una URL puntual de Computrabajo (para `apply-url` y Telegram) sin pasar por el listado. */
  async openDirectJobUrl(page: Page, rawUrl: string): Promise<ScrapedPortalDetail | null> {
    const portalJobId = this.rules.extractPortalJobId('computrabajo', rawUrl);
    if (!portalJobId) return null;
    const cleanUrl = this.rules.cleanJobUrl(rawUrl);
    await page.goto(cleanUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await this.browser.humanDelay(1600, 2600);
    return this.extractCurrentDetail(page, portalJobId, cleanUrl, null, null, null);
  }

  /** Avanza a la página siguiente del listado verificando que la URL haya cambiado realmente. */
  async goToNextPage(page: Page, _currentPageNumber: number): Promise<boolean> {
    const nextBtn = page.locator(CT_SELECTORS.nextPage).first();
    const visible = await nextBtn.isVisible().catch(() => false);
    if (!visible) return false;

    const beforeUrl = page.url();
    const isDisabled = await nextBtn.isDisabled().catch(() => false);
    if (isDisabled) return false;

    await nextBtn.scrollIntoViewIfNeeded().catch(() => {});
    await this.browser.humanDelay(400, 900);
    await nextBtn.click().catch(() => {});
    await this.browser.humanDelay(1800, 3000);

    return page.url() !== beforeUrl;
  }

  /** Ejecuta la postulación en Computrabajo (1 clic directo o completando preguntas adicionales con IA). */
  async applyToCurrentJob(
    page: Page,
    job: JobContext,
    candidate: CandidateBundle,
    mode: ApplyMode,
    runId: number | null,
  ): Promise<PortalApplyResult> {
    const detailLocator = page.locator(CT_SELECTORS.detailContainer).first();
    const applyBtn = detailLocator.locator(CT_SELECTORS.applyButton).first();
    const hasApplyBtn =
      (await applyBtn.isVisible().catch(() => false)) ||
      (await page.locator(CT_SELECTORS.applyButton).first().isVisible().catch(() => false));
    const effectiveApplyBtn = (await applyBtn.isVisible().catch(() => false))
      ? applyBtn
      : page.locator(CT_SELECTORS.applyButton).first();

    if (!hasApplyBtn) {
      const alreadyApplied = await detailLocator
        .locator(CT_SELECTORS.appliedBadge)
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
        errorMessage: 'El botón "Postularme" no está visible en Computrabajo.',
      };
    }

    const appId = this.storage.createApplication(job.jobKey, 'computrabajo', runId, mode);
    let stepsCompleted = 0;

    try {
      if (mode === 'fill-and-pause') {
        const approved = await this.formFiller.confirmBeforeSubmit(job);
        if (!approved) {
          this.storage.updateApplication(appId, 'cancelled', 0);
          this.storage.updateJobStatus(job.jobKey, 'skipped', 'human');
          return { status: 'cancelled', stepsCompleted: 0 };
        }
      }

      await effectiveApplyBtn.scrollIntoViewIfNeeded().catch(() => {});
      await this.browser.humanDelay(500, 1100);
      await effectiveApplyBtn.click();
      await this.browser.humanDelay(1800, 2800);

      // 1. Flujo inline conversacional de "Preguntas de selección" (panel derecho de Computrabajo)
      const inlineResult = await this.handleInlineSelectionQuestions(
        page,
        detailLocator,
        job,
        candidate,
        appId,
        mode,
      );
      if (inlineResult.earlyStop) return inlineResult.earlyStop;
      stepsCompleted += inlineResult.stepsCompleted;

      // 2. Flujo clásico de modal/formulario si Computrabajo abrió un diálogo
      const questionContainer = page.locator(CT_SELECTORS.questionModal).first();
      if (await questionContainer.isVisible().catch(() => false)) {
        const earlyStop = await this.formFiller.fillAndResolveStep({
          page,
          container: questionContainer,
          stepIndex: stepsCompleted + 1,
          job,
          candidate,
          applicationId: appId,
          mode,
        });
        if (earlyStop) return earlyStop;

        const submitBtn = questionContainer.locator(CT_SELECTORS.submitFormButton).first();
        if (await submitBtn.isVisible().catch(() => false)) {
          await submitBtn.scrollIntoViewIfNeeded().catch(() => {});
          await this.browser.humanDelay(400, 900);
          await submitBtn.click();
          await this.browser.humanDelay(1800, 2800);
        }
        stepsCompleted += 1;
      }

      const stillHasInlineQuestions =
        (await detailLocator.locator(CT_SELECTORS.inlineQuestionHeader).first().isVisible().catch(() => false)) ||
        (await page.locator(CT_SELECTORS.inlineQuestionInput).first().isVisible().catch(() => false));
      const stillHasApplyBtn =
        (await detailLocator.locator(CT_SELECTORS.applyButton).first().isVisible().catch(() => false)) ||
        (await page.locator(CT_SELECTORS.applyButton).first().isVisible().catch(() => false));
      const confirmed =
        (await detailLocator.locator(CT_SELECTORS.appliedBadge).first().isVisible().catch(() => false)) ||
        (await page.locator(CT_SELECTORS.appliedBadge).first().isVisible().catch(() => false));

      if (stillHasInlineQuestions || !confirmed) {
        const shouldFail = stillHasInlineQuestions || inlineResult.hadQuestions || stillHasApplyBtn;
        if (shouldFail) {
          const reason = stillHasInlineQuestions
            ? 'Quedaron preguntas de selección pendientes sin completar en Computrabajo.'
            : inlineResult.hadQuestions
              ? 'No se vio confirmación final ("¡Te postulaste correctamente!") tras responder preguntas en Computrabajo.'
              : 'No se confirmó el envío en Computrabajo (el botón "Postularme" sigue activo).';
          this.logger.warn('Computrabajo', `${reason} Oferta: "${job.title}"`);
          this.storage.updateApplication(appId, 'failed', stepsCompleted, {
            code: 'APPLY_NOT_CONFIRMED',
            message: reason,
          });
          this.storage.updateJobStatus(job.jobKey, 'apply_failed');
          return {
            status: 'failed',
            stepsCompleted,
            errorCode: 'APPLY_NOT_CONFIRMED',
            errorMessage: reason,
          };
        }
      }

      stepsCompleted = Math.max(1, stepsCompleted);
      this.storage.updateApplication(appId, 'submitted', stepsCompleted);
      this.storage.updateJobStatus(job.jobKey, 'applied');
      this.logger.success(
        'Computrabajo',
        `Postulación ENVIADA${confirmed ? ' (confirmada)' : ''}: "${job.title}" (${job.company ?? 'Empresa'})`,
      );
      return { status: 'submitted', stepsCompleted };
    } catch (error) {
      const appErr = toAppError(error, 'APPLY_VALIDATION_ERROR');
      this.logger.error('Computrabajo', appErr.message, appErr.code);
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

  /**
   * Resuelve paso a paso el formulario conversacional `form[form-apply-kq]` de Computrabajo
   * dentro de `[data-offers-grid-apply-container]`, usando los atributos exactos del DOM:
   * - `[data-step="<n>"][data-kq-user-step="true"]` y `[data-kq-question-text]`
   * - Radios en `[data-kq-question-radio="<n>"]:not(.hide) label.radio`
   * - Texto libre en `textarea#inputText` (`[answer-kq]`) + envío en `[icon-arrow]` (`span.i_arrow_up`)
   * - Envío final en `[show-btn-apply]:not(.hide) a[data-apply-ac-kq]` ("Enviar mi CV")
   */
  private async handleInlineSelectionQuestions(
    page: Page,
    detailLocator: ReturnType<Page['locator']>,
    job: JobContext,
    candidate: CandidateBundle,
    applicationId: number,
    _mode: ApplyMode,
  ): Promise<{ stepsCompleted: number; hadQuestions: boolean; earlyStop?: PortalApplyResult }> {
    let stepsCompleted = 0;
    let hadQuestions = false;

    const applyContainer = page.locator('[data-offers-grid-apply-container]:not(.hide)').first();
    const kqForm = applyContainer.locator('form[form-apply-kq]').first();

    // Esperar brevemente por si el contenedor de Killer Questions tarda en montarse tras clic en "Postularme"
    const hasKqForm = await kqForm.isVisible({ timeout: 4000 }).catch(() => false);
    if (!hasKqForm) {
      return { stepsCompleted: 0, hadQuestions: false };
    }

    hadQuestions = true;
    const rawNumKq = await kqForm.getAttribute('data-num-kq').catch(() => null);
    const totalSteps = Math.max(
      1,
      Number(rawNumKq) ||
        (await kqForm.locator('[data-kq-user-step="true"]').count().catch(() => 0)) ||
        15,
    );

    const scrollBoxAnswerToBottom = async (): Promise<void> => {
      await applyContainer
        .evaluate((root) => {
          const boxAnswer = root.querySelector<HTMLElement>('[box-answer], .box_answer');
          if (boxAnswer) {
            boxAnswer.scrollTop = boxAnswer.scrollHeight;
          }
          root.scrollTop = root.scrollHeight;
        })
        .catch(() => {});
    };

    const waitUntilVisible = async (
      locator: ReturnType<Page['locator']>,
      timeoutMs = 15000,
    ): Promise<boolean> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        await scrollBoxAnswerToBottom();
        if (await locator.isVisible().catch(() => false)) {
          return true;
        }
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 400));
      }
      return false;
    };

    this.logger.info(
      'Computrabajo',
      `📋 Formulario conversacional detectado (${totalSteps} pregunta/s) en "${job.title}".`,
    );

    for (let step = 1; step <= totalSteps; step++) {
      const alreadyConfirmed =
        (await detailLocator.locator(CT_SELECTORS.appliedBadge).first().isVisible().catch(() => false)) ||
        (await page.locator(CT_SELECTORS.appliedBadge).first().isVisible().catch(() => false));
      if (alreadyConfirmed) {
        break;
      }

      const stepDiv = kqForm.locator(`[data-step="${step}"][data-kq-user-step="true"]`).first();
      const stepVisible = await waitUntilVisible(stepDiv, 15000);
      if (!stepVisible) {
        this.logger.warn(
          'Computrabajo',
          `No apareció el paso ${step}/${totalSteps} en "${job.title}".`,
        );
        break;
      }

      const labelEl = stepDiv.locator('[data-kq-question-text]').first();
      const questionText = (
        (await labelEl.getAttribute('data-kq-question-text').catch(() => '')) ||
        (await labelEl.innerText().catch(() => ''))
      )
        .replace(/\s+/g, ' ')
        .trim();

      if (!questionText) {
        this.logger.warn('Computrabajo', `Pregunta vacía en paso ${step}/${totalSteps}.`);
        break;
      }

      const isRadioStep = (await stepDiv.getAttribute('data-kq-radio').catch(() => null)) === 'true';

      if (isRadioStep) {
        // Esperar a que termine el efecto typewriter y Computrabajo quite `.hide` del grupo de radios
        const radioGroup = stepDiv.locator(`[data-kq-question-radio="${step}"]:not(.hide), .group:not(.hide)`).first();
        const groupVisible = await waitUntilVisible(radioGroup, 15000);
        if (!groupVisible) {
          this.logger.warn(
            'Computrabajo',
            `Timeout esperando opciones radio del paso ${step}/${totalSteps}: "${questionText}".`,
          );
          break;
        }

        const radioLabels = radioGroup.locator('label.radio');
        const optionCount = await radioLabels.count().catch(() => 0);
        const options: Array<{ index: number; text: string }> = [];
        for (let i = 0; i < optionCount; i++) {
          const optText = (
            await radioLabels
              .nth(i)
              .locator('.label_box')
              .first()
              .innerText()
              .catch(async () => radioLabels.nth(i).innerText().catch(() => ''))
          )
            .replace(/\s+/g, ' ')
            .trim();
          if (optText) {
            options.push({ index: i, text: optText });
          }
        }

        if (options.length === 0) {
          this.logger.warn('Computrabajo', `Sin opciones radio visibles en paso ${step}.`);
          break;
        }

        const resolved = await this.formFiller.resolveSingleInlineQuestion({
          page,
          field: {
            fieldKey: `ct_kq_radio_${step}`,
            label: questionText,
            type: 'radio',
            required: true,
            options: options.map((opt) => opt.text),
          },
          stepIndex: step,
          job,
          candidate,
          applicationId,
        });
        if (resolved.earlyStop) {
          return { stepsCompleted, hadQuestions, earlyStop: resolved.earlyStop };
        }
        if (!resolved.value) {
          break;
        }

        const chosenLower = resolved.value.toLowerCase();
        const matched =
          options.find((opt) => opt.text.toLowerCase() === chosenLower) ??
          options.find((opt) => opt.text.toLowerCase().includes(chosenLower)) ??
          options.find((opt) => chosenLower.includes(opt.text.toLowerCase()));

        if (!matched) {
          this.logger.warn(
            'Computrabajo',
            `Opción "${resolved.value}" no coincide con radios [${options.map((o) => o.text).join(', ')}].`,
          );
          break;
        }

        const targetRadio = radioLabels.nth(matched.index);
        await scrollBoxAnswerToBottom();
        await targetRadio.scrollIntoViewIfNeeded().catch(() => {});
        await this.browser.humanDelay(350, 750);
        await targetRadio.click();
        stepsCompleted += 1;
        await this.browser.humanDelay(700, 1200);
        continue;
      }

      // Paso de texto libre (`textarea#inputText` / `[answer-kq]` + `<span icon-arrow>`)
      const textArea = applyContainer.locator('textarea#inputText, textarea[answer-kq]').first();
      const inputReady = await waitUntilVisible(textArea, 15000);
      if (!inputReady) {
        this.logger.warn(
          'Computrabajo',
          `Timeout esperando textarea habilitado en paso ${step}/${totalSteps}: "${questionText}".`,
        );
        break;
      }

      // Esperar a que el textarea esté habilitado (puede estar disabled unos ms durante la transición)
      const enableDeadline = Date.now() + 8000;
      while (Date.now() < enableDeadline) {
        if (await textArea.isEnabled().catch(() => false)) break;
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 300));
      }

      const resolved = await this.formFiller.resolveSingleInlineQuestion({
        page,
        field: {
          fieldKey: `ct_kq_text_${step}`,
          label: questionText,
          type: 'text',
          required: true,
        },
        stepIndex: step,
        job,
        candidate,
        applicationId,
      });
      if (resolved.earlyStop) {
        return { stepsCompleted, hadQuestions, earlyStop: resolved.earlyStop };
      }
      if (!resolved.value) {
        break;
      }

      await textArea.scrollIntoViewIfNeeded().catch(() => {});
      await textArea.click().catch(() => {});
      await textArea.fill(resolved.value);
      await this.browser.humanDelay(350, 750);

      // Botón real de envío en Computrabajo: `<span class="icon i_arrow_up" icon-arrow=""></span>`
      const arrowSendIcon = applyContainer.locator('[icon-arrow], span.i_arrow_up').first();
      if (await arrowSendIcon.isVisible().catch(() => false)) {
        await arrowSendIcon.scrollIntoViewIfNeeded().catch(() => {});
        await arrowSendIcon.click();
      } else {
        await textArea.press('Enter').catch(() => {});
      }

      stepsCompleted += 1;
      await this.browser.humanDelay(700, 1200);
    }

    // Al finalizar todas las preguntas, esperar a que aparezca `[show-btn-apply]:not(.hide) a[data-apply-ac-kq]` ("Enviar mi CV")
    const sendCvBtn = applyContainer
      .locator('[show-btn-apply]:not(.hide) a[data-apply-ac-kq], a[data-apply-ac-kq]')
      .first();
    const canSendCv = await waitUntilVisible(sendCvBtn, 15000);
    if (canSendCv) {
      await sendCvBtn.scrollIntoViewIfNeeded().catch(() => {});
      await this.browser.humanDelay(400, 900);
      await sendCvBtn.click();
      stepsCompleted += 1;

      // Esperar hasta 12s la pantalla de confirmación "¡Te postulaste correctamente!"
      const confirmDeadline = Date.now() + 12000;
      while (Date.now() < confirmDeadline) {
        const isConfirmed =
          (await detailLocator.locator(CT_SELECTORS.appliedBadge).first().isVisible().catch(() => false)) ||
          (await page.locator(CT_SELECTORS.appliedBadge).first().isVisible().catch(() => false));
        if (isConfirmed) break;
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 400));
      }
    }

    return { stepsCompleted, hadQuestions };
  }

  /** Lee título, descripción (con reintentos cortos) y disponibilidad de botón "Postularme" en la página actual. */
  private async extractCurrentDetail(
    page: Page,
    portalJobId: string,
    url: string,
    fallbackTitle: string | null,
    fallbackCompany: string | null,
    fallbackLocation: string | null,
  ): Promise<ScrapedPortalDetail> {
    let description = '';
    const detailLocator = page.locator(CT_SELECTORS.detailContainer).first();
    for (let attempt = 0; attempt < 5; attempt++) {
      description = (await detailLocator.innerText({ timeout: 2000 }).catch(() => '')).trim();
      if (description.length >= 80) break;
      await this.browser.humanDelay(450, 700);
    }

    const headingTitle = (
      await page.locator('h1').first().innerText({ timeout: 2000 }).catch(() => '')
    ).trim();

    const hasApplyButton =
      (await detailLocator.locator(CT_SELECTORS.applyButton).first().isVisible().catch(() => false)) ||
      (await page.locator(CT_SELECTORS.applyButton).first().isVisible().catch(() => false));
    const alreadyApplied =
      !hasApplyButton &&
      (await detailLocator
        .locator(CT_SELECTORS.appliedBadge)
        .first()
        .isVisible()
        .catch(() => false));
    const canApply = !alreadyApplied && hasApplyButton;

    return {
      portal: 'computrabajo',
      portalJobId,
      url,
      title: this.rules.normalizeTitle(headingTitle || fallbackTitle || 'Oferta Computrabajo'),
      company: fallbackCompany,
      location: fallbackLocation,
      description,
      alreadyApplied,
      canApply,
    };
  }
}
