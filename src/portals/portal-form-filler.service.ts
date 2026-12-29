import { Inject, Injectable } from '@nestjs/common';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import type { Locator, Page } from 'playwright';
import {
  FormAnswer,
  FormReasonerService,
  FormStepPlan,
  PortalFormField,
} from '../ai/form-reasoner.service.js';
import type { JobContext } from '../ai/job-evaluator.service.js';
import { BrowserService } from '../browser/browser.service.js';
import type { ApplyMode } from '../common/config.schema.js';
import { CandidateBundle, ConfigService } from '../common/config.service.js';
import { ConsoleLoggerService } from '../common/logger.js';
import { StorageRepository } from '../storage/storage.repository.js';
import { TelegramBotService } from '../telegram/telegram-bot.service.js';
import type { PortalApplyResult } from './portal.types.js';

/**
 * Motor dinámico de inspección y completado de formularios de postulación
 * reutilizable por Computrabajo y Bumeran (preguntas del empleador, salario pretendido,
 * radios, selects, checkboxes y carga de CV).
 */
@Injectable()
export class PortalFormFillerService {
  constructor(
    @Inject(ConfigService) private readonly config: ConfigService,
    @Inject(BrowserService) private readonly browser: BrowserService,
    @Inject(FormReasonerService) private readonly reasoner: FormReasonerService,
    @Inject(StorageRepository) private readonly storage: StorageRepository,
    @Inject(ConsoleLoggerService) private readonly logger: ConsoleLoggerService,
    @Inject(TelegramBotService) private readonly telegram: TelegramBotService,
  ) {}

  /**
   * Inspecciona todos los campos visibles dentro de un contenedor de formulario o modal.
   */
  async inspectFields(container: Locator, stepIndex: number): Promise<PortalFormField[]> {
    return container.evaluate((rootElement, stepIdx) => {
      if (!rootElement) return [] as PortalFormField[];

      rootElement.querySelectorAll('[data-cazador-field]').forEach((node) => {
        node.removeAttribute('data-cazador-field');
      });

      const isVisible = (element: Element): boolean => {
        const htmlEl = element as HTMLElement;
        const style = window.getComputedStyle(htmlEl);
        return (
          style.display !== 'none' &&
          style.visibility !== 'hidden' &&
          htmlEl.offsetParent !== null
        );
      };

      const findLabel = (control: HTMLElement): string => {
        const id = control.getAttribute('id');
        if (id) {
          const explicit = rootElement.querySelector<HTMLLabelElement>(
            `label[for="${id.replace(/"/g, '\\"')}"]`,
          );
          if (explicit?.innerText?.trim()) {
            return explicit.innerText.replace(/\s+/g, ' ').trim();
          }
        }
        const wrapping = control.closest('label');
        if (wrapping?.innerText?.trim()) {
          return wrapping.innerText.replace(/\s+/g, ' ').trim();
        }
        const ariaLabel = control.getAttribute('aria-label')?.trim();
        if (ariaLabel) return ariaLabel;

        const containerGroup = control.closest('div, li, fieldset, section') ?? control.parentElement;
        const prevText = (control.previousElementSibling as HTMLElement | null)?.innerText?.trim();
        if (prevText && prevText.length > 2) {
          return prevText.replace(/\s+/g, ' ');
        }
        const headerEl = containerGroup?.querySelector<HTMLElement>('label, p, h3, h4, span');
        const headerText = headerEl?.innerText?.replace(/\s+/g, ' ').trim();
        if (headerText && headerText.length > 2) return headerText;

        return control.getAttribute('placeholder')?.trim() || 'Pregunta de postulación';
      };

      const fields: PortalFormField[] = [];
      let fieldCounter = 0;

      // 1. Grupos de radio buttons agrupados por atributo `name`
      const radioGroups = new Map<string, HTMLInputElement[]>();
      const allRadios = Array.from(
        rootElement.querySelectorAll<HTMLInputElement>('input[type="radio"]'),
      );
      for (const radio of allRadios) {
        if (!isVisible(radio) && !isVisible(radio.parentElement ?? radio)) continue;
        const groupName = radio.name || `radio_${fieldCounter}`;
        const existing = radioGroups.get(groupName) ?? [];
        existing.push(radio);
        radioGroups.set(groupName, existing);
      }

      for (const [, radios] of radioGroups) {
        if (radios.length === 0) continue;
        fieldCounter += 1;
        const fieldKey = `s${stepIdx}_f${fieldCounter}`;
        const firstRadio = radios[0]!;

        // Priorizar <fieldset>, [role="radiogroup"] o el ancestro común que envuelve a TODOS los radios del grupo
        // (evita quedarse atrapado en un <div> interno de la primera opción).
        const findCommonAncestor = (): HTMLElement | null => {
          let current: HTMLElement | null = firstRadio.parentElement;
          while (current && current !== rootElement) {
            if (radios.every((radioItem) => current!.contains(radioItem))) {
              return current;
            }
            current = current.parentElement;
          }
          return firstRadio.parentElement;
        };

        const groupBox =
          (firstRadio.closest('fieldset') as HTMLElement | null) ??
          (firstRadio.closest('[role="radiogroup"]') as HTMLElement | null) ??
          (firstRadio.closest('.ia-Questions-item, .question, .box_question') as HTMLElement | null) ??
          findCommonAncestor();
        groupBox?.setAttribute('data-cazador-field', fieldKey);

        const options: string[] = [];
        let currentValue = '';
        for (const radio of radios) {
          const explicitLabel = radio.id
            ? rootElement.querySelector<HTMLLabelElement>(
                `label[for="${radio.id.replace(/"/g, '\\"')}"]`,
              )
            : null;
          const wrappingLabel = radio.closest('label') as HTMLLabelElement | null;
          const clickableLabel = explicitLabel ?? wrappingLabel;
          const nextText = (radio.nextElementSibling as HTMLElement | null)?.innerText;
          const optionText = (
            clickableLabel?.innerText ||
            nextText ||
            (radio.value && radio.value !== 'on' ? radio.value : '')
          )
            .replace(/\s+/g, ' ')
            .trim();
          if (optionText) {
            const optionIdx = options.length;
            options.push(optionText);
            radio.setAttribute('data-cazador-radio-idx', String(optionIdx));
            if (clickableLabel) {
              clickableLabel.setAttribute('data-cazador-radio-click', String(optionIdx));
            }
            if (radio.checked) currentValue = optionText;
          }
        }

        // Extraer el enunciado real de la pregunta (nunca confundirlo con el texto de la primera opción)
        const optionSetLower = new Set(options.map((opt) => opt.toLowerCase()));
        const isDistinctQuestion = (text: string | undefined | null): string | null => {
          const cleaned = text?.replace(/\s+/g, ' ').trim() ?? '';
          if (cleaned.length < 3) return null;
          if (optionSetLower.has(cleaned.toLowerCase())) return null;
          return cleaned;
        };

        const labelledById = groupBox?.getAttribute('aria-labelledby');
        const labelledByText = labelledById
          ? labelledById
              .split(/\s+/)
              .map((id) => document.getElementById(id)?.innerText ?? '')
              .join(' ')
          : '';

        const legendText = groupBox?.querySelector<HTMLElement>('legend')?.innerText;
        const headingText = groupBox?.querySelector<HTMLElement>('h2, h3, h4, p')?.innerText;
        const prevSiblingText = (groupBox?.previousElementSibling as HTMLElement | null)?.innerText;
        const parentLegendText = groupBox?.parentElement?.querySelector<HTMLElement>(
          'legend, label, h2, h3, h4, p',
        )?.innerText;

        const label =
          isDistinctQuestion(legendText) ||
          isDistinctQuestion(labelledByText) ||
          isDistinctQuestion(headingText) ||
          isDistinctQuestion(prevSiblingText) ||
          isDistinctQuestion(parentLegendText) ||
          isDistinctQuestion(groupBox?.getAttribute('aria-label')) ||
          findLabel(firstRadio) ||
          'Opción requerida';

        fields.push({
          fieldKey,
          type: 'radio',
          label,
          required:
            radios.some((r) => r.required || r.getAttribute('aria-required') === 'true') ||
            groupBox?.getAttribute('aria-required') === 'true' ||
            label.includes('*'),
          options,
          currentValue: currentValue || undefined,
        });
      }

      // 2. Inputs, textareas y selects
      const controls = Array.from(
        rootElement.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(
          'input, textarea, select',
        ),
      );
      for (const control of controls) {
        if (control instanceof HTMLInputElement) {
          if (['hidden', 'submit', 'button', 'radio', 'search'].includes(control.type)) continue;
          if (control.type !== 'file' && !isVisible(control)) continue;
        } else if (!isVisible(control)) {
          continue;
        }

        fieldCounter += 1;
        const fieldKey = `s${stepIdx}_f${fieldCounter}`;
        control.setAttribute('data-cazador-field', fieldKey);

        const label = findLabel(control);
        const required =
          control.required ||
          control.getAttribute('aria-required') === 'true' ||
          label.includes('*');

        if (control instanceof HTMLSelectElement) {
          const options = Array.from(control.options)
            .map((opt) => opt.text.trim())
            .filter(
              (text) =>
                text.length > 0 &&
                !/^(seleccionar|seleccione|select|elegir|--)/i.test(text),
            );
          const selected = control.selectedOptions[0]?.text?.trim() || '';
          const isPlaceholder = !selected || /^(seleccionar|seleccione|select|elegir|--)/i.test(selected);
          fields.push({
            fieldKey,
            type: 'select',
            label,
            required,
            options,
            currentValue: isPlaceholder ? undefined : selected,
          });
        } else if (control instanceof HTMLTextAreaElement) {
          fields.push({
            fieldKey,
            type: 'textarea',
            label,
            required,
            currentValue: control.value.trim() || undefined,
          });
        } else if (control.type === 'checkbox') {
          fields.push({
            fieldKey,
            type: 'checkbox',
            label,
            required,
            currentValue: control.checked ? 'true' : 'false',
          });
        } else if (control.type === 'file') {
          fields.push({
            fieldKey,
            type: 'file',
            label,
            required,
          });
        } else {
          const inputType =
            control.type === 'number' || control.type === 'tel' || control.type === 'email'
              ? control.type
              : 'text';
          fields.push({
            fieldKey,
            type: inputType,
            label,
            required,
            currentValue: control.value.trim() || undefined,
          });
        }
      }

      return fields;
    }, stepIndex);
  }

  /**
   * Razona con IA y completa los campos pendientes del formulario actual.
   * Devuelve un resultado terminal si requiere cancelar/pausar en headless, o null para continuar al envío.
   */
  async fillAndResolveStep(params: {
    page: Page;
    container: Locator;
    stepIndex: number;
    job: JobContext;
    candidate: CandidateBundle;
    applicationId: number;
    mode: ApplyMode;
  }): Promise<PortalApplyResult | null> {
    const { page, container, stepIndex, job, candidate, applicationId } = params;
    const allFields = await this.inspectFields(container, stepIndex);
    const pendingFields = allFields.filter(
      (field) => !field.currentValue || field.type === 'checkbox',
    );

    if (pendingFields.length === 0) {
      return null;
    }

    this.logger.info(
      'Apply',
      `[${job.portal}] Paso ${stepIndex}: razonando ${pendingFields.length} campo(s) con IA...`,
    );

    const plan = await this.reasoner.planStep(pendingFields, job, candidate);
    const fieldByKey = new Map(pendingFields.map((field) => [field.fieldKey, field]));

    for (const answer of plan.answers) {
      const field = fieldByKey.get(answer.fieldKey);
      if (!field) continue;

      this.logger.info('Apply', `  ❓ Pregunta: ${field.label}`);
      this.logger.success(
        'Apply',
        `  ✍️  Respuesta enviada: "${answer.value}" [${answer.confidence}/${answer.source}]`,
      );
      this.logger.info('Apply', `  🧠 Motivo: ${answer.reasoning}`);

      this.storage.recordApplicationAnswer({
        applicationId,
        stepIndex,
        fieldKey: answer.fieldKey,
        fieldLabel: field.label,
        fieldType: field.type,
        answerValue: answer.value,
        confidence: answer.confidence,
        reasoning: answer.reasoning,
        source: answer.source,
      });

      if (answer.confidence !== 'low' && (field.required || answer.value.trim() !== '')) {
        await this.applyFieldValue(page, field, answer);
      }
    }

    if (plan.needsHuman) {
      return this.handleHumanIntervention(
        page,
        applicationId,
        stepIndex,
        stepIndex - 1,
        job,
        candidate,
        plan,
        fieldByKey,
      );
    }

    return null;
  }

  /**
   * Razona con IA/caché una única pregunta inline (ej. chat "Preguntas de selección" de Computrabajo)
   * y devuelve el valor elegido sin depender de la inspección genérica de formularios.
   */
  async resolveSingleInlineQuestion(params: {
    page: Page;
    field: PortalFormField;
    stepIndex: number;
    job: JobContext;
    candidate: CandidateBundle;
    applicationId: number;
  }): Promise<{ value: string | null; earlyStop?: PortalApplyResult }> {
    const { page, field, stepIndex, job, candidate, applicationId } = params;
    this.logger.info(
      'Apply',
      `[${job.portal}] Pregunta inline ${stepIndex}: "${field.label}" (${field.type}${field.options ? ` · ${field.options.length} opciones` : ''})`,
    );

    const plan = await this.reasoner.planStep([field], job, candidate);
    const answer = plan.answers[0];
    if (answer) {
      this.logger.info('Apply', `  ❓ Pregunta: ${field.label}`);
      this.logger.success(
        'Apply',
        `  ✍️  Respuesta enviada: "${answer.value}" [${answer.confidence}/${answer.source}]`,
      );
      this.logger.info('Apply', `  🧠 Motivo: ${answer.reasoning}`);
      this.storage.recordApplicationAnswer({
        applicationId,
        stepIndex,
        fieldKey: answer.fieldKey,
        fieldLabel: field.label,
        fieldType: field.type,
        answerValue: answer.value,
        confidence: answer.confidence,
        reasoning: answer.reasoning,
        source: answer.source,
      });
    }

    if (plan.needsHuman) {
      const earlyStop = await this.handleHumanIntervention(
        page,
        applicationId,
        stepIndex,
        stepIndex - 1,
        job,
        candidate,
        plan,
        new Map([[field.fieldKey, field]]),
      );
      if (earlyStop) {
        return { value: null, earlyStop };
      }
      const normalizedKey = field.label
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      const cached = this.storage.getCachedAnswer(normalizedKey);
      return { value: cached?.answer_value ?? answer?.value ?? null };
    }

    if (!answer || answer.confidence === 'low' || !answer.value.trim()) {
      return { value: null };
    }
    return { value: answer.value.trim() };
  }

  /**
   * Pide confirmación manual antes de enviar cuando el modo es `fill-and-pause`.
   * Devuelve true si el usuario aprobó enviar, false si canceló.
   */
  async confirmBeforeSubmit(job: JobContext): Promise<boolean> {
    if (this.config.env.HEADLESS && this.telegram.isEnabled) {
      await this.telegram.notifyInterventionNeeded(
        `${job.portal} — ${job.title}`,
        'Postulación lista en modo fill-and-pause. Respondé "continuar" para enviar o "cancelar" para omitir.',
      );
      const reply = (await this.telegram.waitForHumanIntervention()) ?? 'cancelar';
      return !this.isCancelDecision(reply);
    }

    const answer = await this.waitForHumanDecision(
      `📝 [fill-and-pause] Postulación lista en ${job.portal} para "${job.title}" (${job.company ?? 'Empresa'}).\n` +
        `   Revisá Chrome y presioná [ENTER] (o respondé "continuar" en Telegram) para ENVIAR, o 's' para cancelar: `,
    );
    return !this.isCancelDecision(answer);
  }

  /** Aplica el valor razonado a un control HTML individual (texto, select, radio, checkbox o archivo). */
  private async applyFieldValue(
    page: Page,
    field: PortalFormField,
    answer: FormAnswer,
  ): Promise<void> {
    const locator = page.locator(`[data-cazador-field="${field.fieldKey}"]`).first();
    if ((await locator.count()) === 0) return;

    await locator.scrollIntoViewIfNeeded().catch(() => {});
    await this.browser.humanDelay(250, 650);

    switch (field.type) {
      case 'text':
      case 'number':
      case 'tel':
      case 'email':
      case 'textarea': {
        await locator.click().catch(() => {});
        await locator.fill(answer.value);
        break;
      }

      case 'select': {
        try {
          await locator.selectOption({ label: answer.value });
        } catch {
          const matched = field.options?.find(
            (opt) => opt.toLowerCase() === answer.value.toLowerCase(),
          );
          if (matched) {
            await locator.selectOption({ label: matched });
          }
        }
        break;
      }

      case 'radio': {
        const optionIndex = field.options?.findIndex(
          (opt) => opt.toLowerCase() === answer.value.toLowerCase(),
        );
        if (optionIndex !== undefined && optionIndex >= 0) {
          const clickTarget = locator
            .locator(`[data-cazador-radio-click="${optionIndex}"]`)
            .first();
          const radioInput = locator
            .locator(`input[type="radio"][data-cazador-radio-idx="${optionIndex}"]`)
            .first();

          if (await clickTarget.isVisible().catch(() => false)) {
            await clickTarget.click().catch(() => {});
          }
          if ((await radioInput.count().catch(() => 0)) > 0) {
            const isChecked = await radioInput.isChecked().catch(() => false);
            if (!isChecked) {
              await radioInput.check({ force: true }).catch(async () => {
                await radioInput.click({ force: true }).catch(() => {});
              });
            }
          }
        }
        break;
      }

      case 'checkbox': {
        const shouldCheck = answer.value.toLowerCase() === 'true';
        const isChecked = await locator.isChecked().catch(() => false);
        if (shouldCheck === isChecked) break;
        try {
          if (shouldCheck) {
            await locator.check({ force: true, timeout: 3000 });
          } else {
            await locator.uncheck({ force: true, timeout: 3000 });
          }
        } catch {
          await locator
            .evaluate((el: HTMLInputElement, target: boolean) => {
              el.scrollIntoView({ block: 'center', behavior: 'instant' });
              if (el.checked !== target) el.click();
            }, shouldCheck)
            .catch(() => {});
        }
        break;
      }

      case 'file': {
        if (existsSync(answer.value)) {
          await locator.setInputFiles(answer.value);
        }
        break;
      }
    }
  }

  /** Pausa y solicita intervención humana por consola/Telegram; interpreta respuestas en lenguaje natural, completa el formulario y guarda en memoria. */
  private async handleHumanIntervention(
    page: Page,
    applicationId: number,
    stepIndex: number,
    stepsCompleted: number,
    job: JobContext,
    candidate: CandidateBundle,
    plan: FormStepPlan,
    fieldByKey: Map<string, PortalFormField>,
  ): Promise<PortalApplyResult | null> {
    const reason = plan.humanReason ?? 'La IA marcó que requiere revisión manual.';
    const lowConfidenceFields = plan.answers
      .filter((answer) => answer.confidence === 'low')
      .map((answer) => fieldByKey.get(answer.fieldKey))
      .filter((field): field is PortalFormField => Boolean(field));
    const answeredKeys = new Set(plan.answers.map((answer) => answer.fieldKey));
    const missingRequiredFields = Array.from(fieldByKey.values()).filter(
      (field) => field.required && !answeredKeys.has(field.fieldKey),
    );
    const pendingFields = Array.from(
      new Map(
        [...lowConfidenceFields, ...missingRequiredFields].map((field) => [field.fieldKey, field]),
      ).values(),
    );

    const summaryLines = pendingFields.map((field) => {
      const opts = field.options?.length ? ` (Opciones: ${field.options.join(' / ')})` : '';
      return `• ${field.label}${opts}`;
    });

    const telegramDetail = [
      reason,
      ...(summaryLines.length > 0 ? ['', 'Campos con duda:', ...summaryLines] : []),
      '',
      'Respondé directamente con el dato (ej. "24", "2 años", "Sí") para que lo complete y lo guarde en mi memoria, "continuar" si ya lo cargaste en Chrome, o "saltar" / "cancelar" para omitir.',
    ].join('\n');

    this.logger.warn('Apply', `[${job.portal}] Intervención humana requerida: ${reason}`);
    await this.telegram.notifyInterventionNeeded(`${job.portal} — ${job.title}`, telegramDetail);

    if (this.config.env.HEADLESS && !this.telegram.isEnabled) {
      this.storage.updateApplication(applicationId, 'paused_human', stepsCompleted, {
        code: 'APPLY_NEEDS_HUMAN',
        message: reason,
      });
      this.storage.updateJobStatus(job.jobKey, 'paused_human');
      return {
        status: 'paused_human',
        stepsCompleted,
        errorCode: 'APPLY_NEEDS_HUMAN',
        errorMessage: reason,
      };
    }

    const decision = await this.waitForHumanDecision(
      `⚠️  [${job.portal}] ${reason}\n` +
        `   Respondé con el dato (ej. "24", "2 años", "Sí"), [ENTER] si ya lo completaste en Chrome, o 'saltar' para cancelar: `,
    );

    if (decision === '__STOP_RUN__') {
      this.storage.updateApplication(applicationId, 'cancelled', stepsCompleted);
      return { status: 'cancelled', stepsCompleted };
    }

    if (decision === '__TIMEOUT__') {
      this.storage.updateApplication(applicationId, 'cancelled', stepsCompleted);
      this.storage.updateJobStatus(job.jobKey, 'new', 'auto');
      this.logger.warn(
        'Apply',
        `⏱️ [${job.portal}] Tiempo agotado esperando respuesta para "${job.title}". Queda pendiente para reintentar y continúo buscando.`,
      );
      await this.telegram.notifyInterventionNeeded(
        `${job.portal} — ${job.title}`,
        '⏱️ Tiempo agotado esperando respuesta. Omito esta oferta por ahora (queda pendiente para volver a preguntar) y sigo buscando.',
      );
      return { status: 'cancelled', stepsCompleted };
    }

    const normalizedDecision = decision
      .trim()
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');

    if (['s', 'saltar', 'cancelar', 'omitir', 'descartar'].includes(normalizedDecision)) {
      this.storage.updateApplication(applicationId, 'cancelled', stepsCompleted);
      this.storage.updateJobStatus(job.jobKey, 'skipped', 'human');
      return { status: 'cancelled', stepsCompleted };
    }

    if (
      normalizedDecision === '' ||
      ['continuar', 'listo', 'ok', 'seguir'].includes(normalizedDecision) ||
      pendingFields.length === 0
    ) {
      return null;
    }

    // Razonar la respuesta libre del usuario, completar los campos en el DOM y guardar en memoria persistente
    const interpreted = await this.reasoner.interpretHumanReply(
      decision,
      pendingFields,
      job,
      candidate,
    );

    if (interpreted.action === 'cancel') {
      this.storage.updateApplication(applicationId, 'cancelled', stepsCompleted);
      this.storage.updateJobStatus(job.jobKey, 'skipped', 'human');
      return { status: 'cancelled', stepsCompleted };
    }

    if (interpreted.action === 'fill' && interpreted.answers.length > 0) {
      const appliedDetails: string[] = [];
      for (const answer of interpreted.answers) {
        const field = fieldByKey.get(answer.fieldKey);
        if (!field || !answer.value.trim()) continue;

        await this.applyFieldValue(page, field, answer);
        this.storage.recordApplicationAnswer({
          applicationId,
          stepIndex,
          fieldKey: answer.fieldKey,
          fieldLabel: field.label,
          fieldType: field.type,
          answerValue: answer.value,
          confidence: 'high',
          reasoning: answer.reasoning,
          source: 'human',
        });
        this.reasoner.saveLearnedAnswer(field, answer.value);
        appliedDetails.push(`${field.label} => "${answer.value}"`);
        this.logger.success(
          'Apply',
          `🧠 [${job.portal}] Dato interpretado desde Telegram: "${field.label}" => "${answer.value}"`,
        );
      }

      for (const fact of interpreted.learnedFacts) {
        const saved = this.storage.upsertCandidateFact(fact.key, fact.value, 'telegram');
        appliedDetails.push(`Memoria guardada: ${saved.factKey} = ${saved.factValue}`);
      }

      if (appliedDetails.length > 0) {
        await this.telegram.notifyMemoryApplied(`${job.portal} — ${job.title}`, appliedDetails);
      }
    }

    return null;
  }

  /**
   * Si hay un visor activo (TTY local o Docker con `ENABLE_VNC=true`), pausa hasta 7 minutos
   * para que el usuario resuelva un CAPTCHA en la pestaña abierta sin cerrarla.
   * Si no hay visor activo (`ENABLE_VNC=false`), devuelve `'no_viewer'` de inmediato.
   */
  async waitForChallengeIfInteractive(
    portalName: string,
    jobTitle: string,
  ): Promise<'resolved' | 'cancelled' | 'no_viewer'> {
    const hasInteractiveViewer =
      !this.config.env.HEADLESS && (process.stdin.isTTY || process.env.ENABLE_VNC === 'true');
    if (!hasInteractiveViewer) {
      return 'no_viewer';
    }

    const reason = `Se detectó un desafío/CAPTCHA durante la postulación de "${jobTitle}". Resolvélo en Chrome/noVNC y respondé "listo" para continuar (o "s" para omitir).`;
    this.logger.warn(portalName, reason);
    await this.telegram.notifyInterventionNeeded(portalName, reason);

    const decision = await this.waitForHumanDecision(
      `🛡️  [${portalName}] ${reason}\n` +
        `   Presioná [ENTER] (o respondé "listo" en Telegram) cuando termines, o 's' para omitir: `,
    );
    return this.isCancelDecision(decision) ? 'cancelled' : 'resolved';
  }

  /** Normaliza la respuesta humana para detectar si pidió cancelar o saltar la oferta actual. */
  private isCancelDecision(rawDecision: string): boolean {
    const normalized = rawDecision
      .trim()
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
    return ['s', 'saltar', 'cancelar', 'no', 'omitir'].includes(normalized);
  }

  /** Espera respuesta humana por consola y/o Telegram evitando leer stdin cuando no hay TTY (Docker). */
  private async waitForHumanDecision(consolePrompt: string): Promise<string> {
    if ((this.config.env.HEADLESS || !process.stdin.isTTY) && this.telegram.isEnabled) {
      this.logger.info('Apply', 'Esperando respuesta en Telegram...');
      return (await this.telegram.waitForHumanIntervention()) ?? '__TIMEOUT__';
    }
    if (!this.telegram.isEnabled) {
      return this.promptUser(`\n${consolePrompt}`);
    }

    const abortController = new AbortController();
    const consolePromise = this.promptUser(`\n${consolePrompt}`, abortController.signal);
    const telegramPromise = this.telegram.waitForHumanIntervention().then((reply) => {
      abortController.abort();
      return reply ?? '__TIMEOUT__';
    });
    return Promise.race([consolePromise, telegramPromise]);
  }

  /** Lee una línea desde consola local con soporte de cancelación vía AbortSignal. */
  private async promptUser(question: string, signal?: AbortSignal): Promise<string> {
    const readlineInterface = createInterface({ input, output });
    try {
      const answer = signal
        ? await readlineInterface.question(question, { signal })
        : await readlineInterface.question(question);
      return answer.trim();
    } catch {
      return '';
    } finally {
      readlineInterface.close();
    }
  }
}
