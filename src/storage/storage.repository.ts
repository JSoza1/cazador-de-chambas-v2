import { Inject, Injectable } from '@nestjs/common';
import type { PortalId } from '../common/config.schema.js';
import { sanitizeMessage } from '../common/errors.js';
import { SqliteService } from './sqlite.service.js';

export type JobStatus =
  | 'new'
  | 'rejected_title'
  | 'rejected_location'
  | 'rejected_language'
  | 'rejected_ai'
  | 'ai_fit'
  | 'external_fit'
  | 'applied'
  | 'apply_failed'
  | 'paused_human'
  | 'skipped';

export interface StoredJob {
  job_key: string;
  portal: PortalId;
  portal_job_id: string;
  url: string;
  title: string;
  company: string | null;
  location: string | null;
  description: string | null;
  status: JobStatus;
  ai_fit: number | null;
  ai_score: number | null;
  ai_summary: string | null;
  ai_policy_hash: string | null;
  reviewed_by: string;
}

export interface RunStats {
  cardsSeen: number;
  newJobs: number;
  aiFitCount: number;
  appliedCount: number;
}

/**
 * Construye la clave canónica compuesta de una oferta multi-portal (`portal:id`).
 */
export function buildJobKey(portal: PortalId, portalJobId: string): string {
  return `${portal}:${portalJobId}`;
}

/**
 * Repositorio centralizado de persistencia sobre SQLite nativo (`node:sqlite`).
 * Gestiona ofertas multi-portal, corridas, postulaciones, caché de respuestas y estado clave-valor.
 */
@Injectable()
export class StorageRepository {
  constructor(@Inject(SqliteService) private readonly sqlite: SqliteService) {}

  private nowIso(): string {
    return new Date().toISOString();
  }

  // --- Corridas de búsqueda ---

  /** Registra el inicio de una nueva búsqueda en `search_runs` y devuelve su ID. */
  startRun(mode: string): number {
    const stmt = this.sqlite.db.prepare(
      `INSERT INTO search_runs (started_at, mode, status) VALUES (?, ?, 'running')`,
    );
    const result = stmt.run(this.nowIso(), mode);
    return Number(result.lastInsertRowid);
  }

  /** Cierra una búsqueda con sus métricas finales y error opcional sanitizado. */
  finishRun(
    runId: number,
    status: 'completed' | 'failed' | 'cancelled',
    stats: RunStats,
    error?: { code: string; message: string },
  ): void {
    this.sqlite.db
      .prepare(
        `UPDATE search_runs
         SET finished_at = ?, status = ?, cards_seen = ?, new_jobs = ?,
             ai_fit_count = ?, applied_count = ?, error_code = ?, error_message = ?
         WHERE id = ?`,
      )
      .run(
        this.nowIso(),
        status,
        stats.cardsSeen,
        stats.newJobs,
        stats.aiFitCount,
        stats.appliedCount,
        error?.code ?? null,
        error ? sanitizeMessage(error.message) : null,
        runId,
      );
  }

  // --- Ofertas multi-portal ---

  /** Busca una oferta ya registrada por su clave compuesta `portal:id`. */
  findJobByKey(jobKey: string): StoredJob | null {
    const row = this.sqlite.db
      .prepare(
        `SELECT job_key, portal, portal_job_id, url, title, company, location, description,
                status, ai_fit, ai_score, ai_summary, ai_policy_hash, reviewed_by
         FROM jobs WHERE job_key = ?`,
      )
      .get(jobKey) as StoredJob | undefined;
    return row ?? null;
  }

  /** Inserta una oferta nueva o actualiza metadatos preservando siempre estados `applied` o revisados por humano. */
  upsertJob(input: {
    portal: PortalId;
    portalJobId: string;
    url: string;
    title: string;
    company?: string | null;
    location?: string | null;
    description?: string | null;
    searchId?: string | null;
    status: JobStatus;
    matchedKeyword?: string | null;
  }): { jobKey: string; isNew: boolean } {
    const jobKey = buildJobKey(input.portal, input.portalJobId);
    const existing = this.findJobByKey(jobKey);
    const now = this.nowIso();

    if (!existing) {
      this.sqlite.db
        .prepare(
          `INSERT INTO jobs (
            job_key, portal, portal_job_id, url, title, company, location, description,
            search_id, first_seen_at, last_seen_at, status, matched_keyword
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          jobKey,
          input.portal,
          input.portalJobId,
          input.url,
          input.title,
          input.company ?? null,
          input.location ?? null,
          input.description ?? null,
          input.searchId ?? null,
          now,
          now,
          input.status,
          input.matchedKeyword ?? null,
        );
      return { jobKey, isNew: true };
    }

    // Nunca sobrescribir una oferta ya postulada o revisada manualmente por el usuario
    const nextStatus =
      existing.status === 'applied' || existing.reviewed_by === 'human'
        ? existing.status
        : input.status;

    this.sqlite.db
      .prepare(
        `UPDATE jobs
         SET url = ?, title = ?, company = COALESCE(?, company),
             location = COALESCE(?, location), description = COALESCE(?, description),
             last_seen_at = ?, status = ?, matched_keyword = COALESCE(?, matched_keyword)
         WHERE job_key = ?`,
      )
      .run(
        input.url,
        input.title,
        input.company ?? null,
        input.location ?? null,
        input.description ?? null,
        now,
        nextStatus,
        input.matchedKeyword ?? null,
        jobKey,
      );
    return { jobKey, isNew: false };
  }

  /** Guarda el puntaje, veredicto y `policyHash` de la evaluación realizada por IA. */
  saveAiEvaluation(input: {
    jobKey: string;
    fit: boolean;
    score: number;
    summary: string;
    reasoningJson: string;
    policyHash: string;
    status: JobStatus;
  }): void {
    this.sqlite.db
      .prepare(
        `UPDATE jobs
         SET ai_fit = ?, ai_score = ?, ai_summary = ?, ai_reasoning_json = ?,
             ai_policy_hash = ?, status = ?, last_seen_at = ?
         WHERE job_key = ?`,
      )
      .run(
        input.fit ? 1 : 0,
        input.score,
        input.summary,
        input.reasoningJson,
        input.policyHash,
        input.status,
        this.nowIso(),
        input.jobKey,
      );
  }

  updateJobStatus(jobKey: string, status: JobStatus, reviewedBy?: string): void {
    if (reviewedBy) {
      this.sqlite.db
        .prepare(`UPDATE jobs SET status = ?, reviewed_by = ?, last_seen_at = ? WHERE job_key = ?`)
        .run(status, reviewedBy, this.nowIso(), jobKey);
    } else {
      this.sqlite.db
        .prepare(`UPDATE jobs SET status = ?, last_seen_at = ? WHERE job_key = ?`)
        .run(status, this.nowIso(), jobKey);
    }
  }

  // --- Postulaciones y caché de respuestas ---

  /** Cuenta cuántas postulaciones con estado `submitted` se enviaron en la fecha UTC actual. */
  countApplicationsToday(): number {
    const todayPrefix = this.nowIso().slice(0, 10);
    const row = this.sqlite.db
      .prepare(
        `SELECT COUNT(*) AS total FROM applications
         WHERE status = 'submitted' AND created_at LIKE ?`,
      )
      .get(`${todayPrefix}%`) as { total: number };
    return row.total;
  }

  /**
   * Resetea ofertas marcadas como `applied` o `apply_failed` de un portal puntual
   * (vuelven a estado `new` y `reviewed_by='auto'`) para que el próximo ciclo vuelva a intentar postularlas.
   */
  resetPortalAppliedJobs(portal: PortalId): number {
    const res = this.sqlite.db
      .prepare(
        `UPDATE jobs
         SET status = 'new', reviewed_by = 'auto', last_seen_at = ?
         WHERE portal = ? AND status IN ('applied', 'apply_failed')`,
      )
      .run(this.nowIso(), portal);
    return Number(res.changes ?? 0);
  }

  /** Crea un registro de postulación en progreso vinculado a la oferta y al portal. */
  createApplication(jobKey: string, portal: PortalId, runId: number | null, mode: string): number {
    const now = this.nowIso();
    const res = this.sqlite.db
      .prepare(
        `INSERT INTO applications (job_key, portal, run_id, mode, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'in_progress', ?, ?)`,
      )
      .run(jobKey, portal, runId, mode, now, now);
    return Number(res.lastInsertRowid);
  }

  updateApplication(
    applicationId: number,
    status: 'submitted' | 'paused_human' | 'cancelled' | 'failed',
    stepsCompleted: number,
    error?: { code: string; message: string },
  ): void {
    this.sqlite.db
      .prepare(
        `UPDATE applications
         SET status = ?, steps_completed = ?, error_code = ?, error_message = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        status,
        stepsCompleted,
        error?.code ?? null,
        error ? sanitizeMessage(error.message) : null,
        this.nowIso(),
        applicationId,
      );
  }

  recordApplicationAnswer(input: {
    applicationId: number;
    stepIndex: number;
    fieldKey: string;
    fieldLabel: string;
    fieldType: string;
    answerValue: string;
    confidence: string;
    reasoning: string;
    source: 'ai' | 'cache' | 'human';
  }): void {
    this.sqlite.db
      .prepare(
        `INSERT INTO application_answers (
          application_id, step_index, field_key, field_label, field_type,
          answer_value, confidence, reasoning, source, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.applicationId,
        input.stepIndex,
        input.fieldKey,
        input.fieldLabel,
        input.fieldType,
        input.answerValue,
        input.confidence,
        input.reasoning,
        input.source,
        this.nowIso(),
      );
  }

  // --- Memoria persistente de datos extra del candidato (aprendidos por Telegram o editados) ---
  listCandidateFacts(): Array<{ factKey: string; factValue: string; source: string; updatedAt: string }> {
    const rows = this.sqlite.db
      .prepare(
        `SELECT fact_key, fact_value, source, updated_at
         FROM candidate_memory
         ORDER BY updated_at DESC`,
      )
      .all() as Array<{
      fact_key: string;
      fact_value: string;
      source: string;
      updated_at: string;
    }>;
    return rows.map((row) => ({
      factKey: row.fact_key,
      factValue: row.fact_value,
      source: row.source,
      updatedAt: row.updated_at,
    }));
  }

  upsertCandidateFact(
    rawKey: string,
    rawValue: string,
    source: 'telegram' | 'console' | 'manual' = 'telegram',
  ): { factKey: string; factValue: string } {
    const factKey = rawKey.trim().toLowerCase().replace(/\s+/g, ' ');
    const factValue = rawValue.trim();
    this.sqlite.db
      .prepare(
        `INSERT INTO candidate_memory (fact_key, fact_value, source, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(fact_key) DO UPDATE SET
           fact_value = excluded.fact_value,
           source = excluded.source,
           updated_at = excluded.updated_at`,
      )
      .run(factKey, factValue, source, this.nowIso());
    return { factKey, factValue };
  }

  deleteCandidateFact(rawKey: string): boolean {
    const normalized = rawKey.trim().toLowerCase().replace(/\s+/g, ' ');
    const res = this.sqlite.db
      .prepare('DELETE FROM candidate_memory WHERE LOWER(fact_key) = ?')
      .run(normalized);
    return Number(res.changes ?? 0) > 0;
  }

  /** Indica si ya se notificó al usuario el motivo por el cual no se postuló a esta oferta. */
  hasNotifiedNotApplied(jobKey: string): boolean {
    const row = this.sqlite.db
      .prepare('SELECT 1 AS found FROM notified_not_applied WHERE job_key = ?')
      .get(jobKey) as { found: number } | undefined;
    return row !== undefined;
  }

  /** Registra las ofertas ya informadas en el resumen de no postuladas para no repetirlas. */
  markNotifiedNotApplied(entries: ReadonlyArray<{ jobKey: string; reason: string }>): void {
    if (entries.length === 0) return;
    const now = this.nowIso();
    const stmt = this.sqlite.db.prepare(
      `INSERT INTO notified_not_applied (job_key, reason, notified_at)
       VALUES (?, ?, ?)
       ON CONFLICT(job_key) DO UPDATE SET
         reason = excluded.reason,
         notified_at = excluded.notified_at`,
    );
    for (const entry of entries) {
      stmt.run(entry.jobKey, entry.reason, now);
    }
  }

  getCachedAnswer(normalizedQuestion: string): { answer_value: string; field_type: string } | null {
    const row = this.sqlite.db
      .prepare(
        `SELECT answer_value, field_type FROM answer_cache WHERE normalized_question = ?`,
      )
      .get(normalizedQuestion) as { answer_value: string; field_type: string } | undefined;
    return row ?? null;
  }

  saveCachedAnswer(
    normalizedQuestion: string,
    fieldType: string,
    answerValue: string,
    confirmedBy: 'ai' | 'human',
  ): void {
    this.sqlite.db
      .prepare(
        `INSERT INTO answer_cache (normalized_question, field_type, answer_value, confirmed_by, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(normalized_question) DO UPDATE SET
           field_type = excluded.field_type,
           answer_value = excluded.answer_value,
           confirmed_by = excluded.confirmed_by,
           updated_at = excluded.updated_at`,
      )
      .run(normalizedQuestion, fieldType, answerValue, confirmedBy, this.nowIso());
  }

  // --- Eventos y estado clave-valor ---

  logEvent(
    level: 'info' | 'warn' | 'error',
    message: string,
    code?: string,
    runId?: number | null,
  ): void {
    this.sqlite.db
      .prepare(
        `INSERT INTO events (run_id, level, code, message, created_at) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(runId ?? null, level, code ?? null, sanitizeMessage(message), this.nowIso());
  }

  getState(key: string): string | null {
    const row = this.sqlite.db
      .prepare(`SELECT value FROM kv_state WHERE key = ?`)
      .get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setState(key: string, value: string): void {
    this.sqlite.db
      .prepare(
        `INSERT INTO kv_state (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, this.nowIso());
  }

  /** Devuelve métricas agregadas por portal, por estado, postulaciones de hoy y últimos errores. */
  getStats(): {
    jobsByStatus: Record<string, number>;
    jobsByPortal: Record<string, number>;
    appliedToday: number;
    recentRuns: Array<Record<string, unknown>>;
    recentErrors: Array<Record<string, unknown>>;
  } {
    const statusRows = this.sqlite.db
      .prepare(`SELECT status, COUNT(*) AS count FROM jobs GROUP BY status`)
      .all() as Array<{ status: string; count: number }>;
    const jobsByStatus: Record<string, number> = {};
    for (const row of statusRows) {
      jobsByStatus[row.status] = row.count;
    }

    const portalRows = this.sqlite.db
      .prepare(`SELECT portal, COUNT(*) AS count FROM jobs GROUP BY portal`)
      .all() as Array<{ portal: string; count: number }>;
    const jobsByPortal: Record<string, number> = {};
    for (const row of portalRows) {
      jobsByPortal[row.portal] = row.count;
    }

    const recentRuns = this.sqlite.db
      .prepare(
        `SELECT id, started_at, finished_at, mode, status, cards_seen, new_jobs, ai_fit_count, applied_count
         FROM search_runs ORDER BY id DESC LIMIT 5`,
      )
      .all() as Array<Record<string, unknown>>;

    const recentErrors = this.sqlite.db
      .prepare(
        `SELECT created_at, code, message FROM events WHERE level = 'error' ORDER BY id DESC LIMIT 10`,
      )
      .all() as Array<Record<string, unknown>>;

    return {
      jobsByStatus,
      jobsByPortal,
      appliedToday: this.countApplicationsToday(),
      recentRuns,
      recentErrors,
    };
  }
}
