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
  inlineQuestionHeader: ':is(h1, h2, h3, h4, p, div, span):has-text("Preguntas de selección")',
  inlineQuestionInput:
    'input[placeholder*="Escribe tu respuesta" i]:visible, textarea[placeholder*="Escribe tu respuesta" i]:visible',
  sendCvButton: 'button:has-text("Enviar mi CV"), a:has-text("Enviar mi CV")',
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
   * Resuelve paso a paso el panel inline "Preguntas de selección" de Computrabajo.
   * Maneja la animación typewriter (espera a que el texto deje de cambiar y aparezcan las opciones),
   * scroll automático del contenedor interno, preguntas de opciones/radio y texto libre,
   * y el clic final en "Enviar mi CV" esperando "¡Te postulaste correctamente!".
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
    let lastAnsweredQuestion = '';
    const maxInlineSteps = 15;

    const scrollPanelToBottom = async (): Promise<void> => {
      await detailLocator
        .evaluate((root) => {
          root.scrollTop = root.scrollHeight;
          const scrollables = root.querySelectorAll<HTMLElement>('*');
          for (const el of scrollables) {
            if (el.scrollHeight > el.clientHeight + 20) {
              el.scrollTop = el.scrollHeight;
            }
          }
        })
        .catch(() => {});
    };

    const readLatestQuestion = async (): Promise<string> =>
      detailLocator
        .evaluate((root) => {
          const ignored = [
            'preguntas de selección',
            'ya casi estamos',
            'respuesta generada con ia',
            'editar',
            'usar respuesta',
            'escribe tu respuesta',
            'volver al detalle',
            'enviar mi cv',
            'ofertas similares',
          ];
          const candidates = Array.from(
            root.querySelectorAll<HTMLElement>('h2, h3, h4, strong, p, label'),
          )
            .filter((el) => {
              const style = window.getComputedStyle(el);
              if (
                style.display === 'none' ||
                style.visibility === 'hidden' ||
                el.offsetParent === null
              ) {
                return false;
              }
              // Excluir textos dentro de botones, radios o tarjetas de opciones
              if (el.closest('button, [role="radio"]')) return false;
              if (el.querySelector('input[type="radio"]')) return false;
              return true;
            })
            .map((el) => el.innerText.replace(/\s+/g, ' ').trim())
            .filter((txt) => {
              if (txt.length < 6 || txt.length > 260) return false;
              const lower = txt.toLowerCase();
              return !ignored.some((ign) => lower.includes(ign));
            });

          // Tomar siempre la ÚLTIMA pregunta visible (las anteriores quedan arriba en el historial)
          const withQuestionMark = candidates.filter((txt) => txt.includes('?') || txt.includes('¿'));
          if (withQuestionMark.length > 0) {
            return withQuestionMark[withQuestionMark.length - 1] ?? '';
          }
          return candidates[candidates.length - 1] ?? '';
        })
        .catch(() => '');

    const collectVisibleRadioOptions = async (): Promise<Array<{ id: string; text: string }>> =>
      detailLocator
        .evaluate((root) => {
          root.querySelectorAll('[data-cazador-ct-opt]').forEach((node) => {
            node.removeAttribute('data-cazador-ct-opt');
          });

          const isVisible = (el: HTMLElement): boolean => {
            const style = window.getComputedStyle(el);
            return (
              style.display !== 'none' &&
              style.visibility !== 'hidden' &&
              el.offsetParent !== null
            );
          };

          const rawTargets: HTMLElement[] = [];
          const seen = new Set<HTMLElement>();

          const radioInputs = Array.from(root.querySelectorAll<HTMLInputElement>('input[type="radio"]'));
          for (const input of radioInputs) {
            if (input.disabled) continue;
            const label =
              input.closest<HTMLElement>('label') ??
              (input.id
                ? root.querySelector<HTMLElement>(`label[for="${input.id.replace(/"/g, '\\"')}"]`)
                : null) ??
              input.parentElement;
            if (label && isVisible(label) && !seen.has(label)) {
              seen.add(label);
              rawTargets.push(label);
            }
          }

          if (rawTargets.length === 0) {
            const roleRadios = Array.from(root.querySelectorAll<HTMLElement>('[role="radio"]'));
            for (const el of roleRadios) {
              if (isVisible(el) && !seen.has(el)) {
                seen.add(el);
                rawTargets.push(el);
              }
            }
          }

          const options: Array<{ id: string; text: string }> = [];
          for (let i = 0; i < rawTargets.length; i++) {
            const el = rawTargets[i];
            if (!el) continue;
            const text = el.innerText.replace(/\s+/g, ' ').trim();
            if (!text || text.length > 180) continue;
            const id = `ct_opt_${i}`;
            el.setAttribute('data-cazador-ct-opt', id);
            options.push({ id, text });
          }
          return options;
        })
        .catch(() => []);

    /**
     * Espera hasta `timeoutMs` a que ocurra una de estas condiciones estables:
     * - Confirmación final ("¡Te postulaste correctamente!")
     * - Botón final "Enviar mi CV"
     * - Nueva pregunta con texto estable (fin de animación typewriter) + controles listos (radios o input habilitado)
     */
    const waitForStableState = async (
      previousQuestion: string,
      timeoutMs = 15000,
    ): Promise<'confirmed' | 'send_cv' | 'question_ready' | 'timeout'> => {
      const deadline = Date.now() + timeoutMs;
      let lastSeenText = '';
      let stableTicks = 0;

      while (Date.now() < deadline) {
        await scrollPanelToBottom();

        const isConfirmed =
          (await detailLocator.locator(CT_SELECTORS.appliedBadge).first().isVisible().catch(() => false)) ||
          (await page.locator(CT_SELECTORS.appliedBadge).first().isVisible().catch(() => false));
        if (isConfirmed) return 'confirmed';

        const hasSendCv =
          (await detailLocator.locator(CT_SELECTORS.sendCvButton).first().isVisible().catch(() => false)) ||
          (await page.locator(CT_SELECTORS.sendCvButton).first().isVisible().catch(() => false));
        if (hasSendCv) return 'send_cv';

        const currentText = await readLatestQuestion();
        if (currentText && currentText !== previousQuestion) {
          if (currentText === lastSeenText) {
            stableTicks += 1;
          } else {
            lastSeenText = currentText;
            stableTicks = 0;
          }

          // Exigir 2 ticks consecutivos (~1s) sin cambios para asegurar que terminó el efecto typewriter
          if (stableTicks >= 2) {
            const radios = await collectVisibleRadioOptions();
            const inputLoc = page.locator(CT_SELECTORS.inlineQuestionInput).first();
            const inputReady =
              (await inputLoc.isVisible().catch(() => false)) &&
              (await inputLoc.isEnabled().catch(() => false));
            if (radios.length > 0 || inputReady) {
              return 'question_ready';
            }
          }
        }

        await new Promise((resolvePromise) => setTimeout(resolvePromise, 450));
      }

      return 'timeout';
    };

    for (let step = 1; step <= maxInlineSteps; step++) {
      await scrollPanelToBottom();

      const hasHeader = await detailLocator
        .locator(CT_SELECTORS.inlineQuestionHeader)
        .first()
        .isVisible()
        .catch(() => false);
      const inlineInput = page.locator(CT_SELECTORS.inlineQuestionInput).first();
      const hasInlineInput = await inlineInput.isVisible().catch(() => false);
      const sendCvBtn = detailLocator.locator(CT_SELECTORS.sendCvButton).first();
      const sendCvBtnFallback = page.locator(CT_SELECTORS.sendCvButton).first();
      const hasSendCv =
        (await sendCvBtn.isVisible().catch(() => false)) ||
        (await sendCvBtnFallback.isVisible().catch(() => false));

      if (!hasHeader && !hasInlineInput && !hasSendCv) {
        break;
      }
      hadQuestions = true;

      // Esperar a que termine la animación typewriter o aparezca "Enviar mi CV" / confirmación
      const state = await waitForStableState(lastAnsweredQuestion, 15000);
      if (state === 'confirmed') {
        break;
      }

      if (state === 'send_cv') {
        const targetBtn = (await sendCvBtn.isVisible().catch(() => false))
          ? sendCvBtn
          : sendCvBtnFallback;
        await targetBtn.scrollIntoViewIfNeeded().catch(() => {});
        await this.browser.humanDelay(400, 900);
        await targetBtn.click().catch(() => {});
        stepsCompleted += 1;
        await waitForStableState(lastAnsweredQuestion, 12000);
        break;
      }

      if (state === 'timeout') {
        this.logger.warn(
          'Computrabajo',
          `Timeout esperando siguiente pregunta inline (paso ${step}) en "${job.title}".`,
        );
        break;
      }

      await scrollPanelToBottom();
      const activeQuestion = await readLatestQuestion();
      if (!activeQuestion) {
        break;
      }

      const radioOptions = await collectVisibleRadioOptions();

      if (radioOptions.length > 0) {
        // Pregunta de opciones/radio (al hacer clic en la opción avanza automáticamente a la siguiente pregunta)
        const resolved = await this.formFiller.resolveSingleInlineQuestion({
          page,
          field: {
            fieldKey: `ct_inline_radio_${step}`,
            label: activeQuestion,
            type: 'radio',
            required: true,
            options: radioOptions.map((opt) => opt.text),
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
        const matchedOpt =
          radioOptions.find((opt) => opt.text.toLowerCase() === chosenLower) ??
          radioOptions.find((opt) => opt.text.toLowerCase().includes(chosenLower)) ??
          radioOptions.find((opt) => chosenLower.includes(opt.text.toLowerCase()));

        if (!matchedOpt) {
          this.logger.warn(
            'Computrabajo',
            `Opción elegida "${resolved.value}" no coincide con radios visibles en "${activeQuestion}".`,
          );
          break;
        }

        const optLoc = detailLocator.locator(`[data-cazador-ct-opt="${matchedOpt.id}"]`).first();
        await optLoc.scrollIntoViewIfNeeded().catch(() => {});
        await this.browser.humanDelay(300, 700);
        await optLoc.click().catch(() => {});
        lastAnsweredQuestion = activeQuestion;
        stepsCompleted += 1;
        await this.browser.humanDelay(800, 1400);
        continue;
      }

      // Pregunta de texto libre ("Escribe tu respuesta aquí" + botón flecha ↑)
      const resolved = await this.formFiller.resolveSingleInlineQuestion({
        page,
        field: {
          fieldKey: `ct_inline_text_${step}`,
          label: activeQuestion,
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

      await inlineInput.scrollIntoViewIfNeeded().catch(() => {});
      await inlineInput.click().catch(() => {});
      await inlineInput.fill(resolved.value);
      await this.browser.humanDelay(350, 750);

      const sendBtn = inlineInput
        .locator(
          'xpath=ancestor::*[self::form or self::div][1]//button[not(contains(., "Editar")) and not(contains(., "Usar respuesta"))]',
        )
        .last();
      if (await sendBtn.isVisible().catch(() => false)) {
        await sendBtn.scrollIntoViewIfNeeded().catch(() => {});
        await sendBtn.click().catch(() => {});
      } else {
        await inlineInput.press('Enter').catch(() => {});
      }

      lastAnsweredQuestion = activeQuestion;
      stepsCompleted += 1;
      await this.browser.humanDelay(800, 1400);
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
