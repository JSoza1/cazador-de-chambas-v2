import { Inject, Injectable, OnApplicationShutdown, Optional } from '@nestjs/common';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ConfigService } from '../common/config.service.js';

/**
 * Servicio de conexión SQLite nativo de Node.js 24+ (`node:sqlite`, modo WAL).
 * Crea y migra las tablas multi-portal para ofertas, postulaciones, caché de respuestas,
 * agenda de ejecución y eventos de auditoría.
 */
@Injectable()
export class SqliteService implements OnApplicationShutdown {
  public readonly db: DatabaseSync;

  constructor(
    @Inject(ConfigService) config: ConfigService,
    @Optional() customDbPath?: string,
  ) {
    const targetPath = customDbPath ?? config.dbPath;
    if (targetPath !== ':memory:') {
      mkdirSync(dirname(targetPath), { recursive: true });
    }
    this.db = new DatabaseSync(targetPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS search_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        cards_seen INTEGER NOT NULL DEFAULT 0,
        new_jobs INTEGER NOT NULL DEFAULT 0,
        ai_fit_count INTEGER NOT NULL DEFAULT 0,
        applied_count INTEGER NOT NULL DEFAULT 0,
        error_code TEXT,
        error_message TEXT
      );

      CREATE TABLE IF NOT EXISTS jobs (
        job_key TEXT PRIMARY KEY,
        portal TEXT NOT NULL,
        portal_job_id TEXT NOT NULL,
        url TEXT NOT NULL,
        title TEXT NOT NULL,
        company TEXT,
        location TEXT,
        description TEXT,
        search_id TEXT,
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        status TEXT NOT NULL,
        matched_keyword TEXT,
        ai_fit INTEGER,
        ai_score INTEGER,
        ai_summary TEXT,
        ai_reasoning_json TEXT,
        ai_policy_hash TEXT,
        reviewed_by TEXT NOT NULL DEFAULT 'none'
      );

      CREATE INDEX IF NOT EXISTS idx_jobs_portal_status ON jobs(portal, status);

      CREATE TABLE IF NOT EXISTS applications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_key TEXT NOT NULL REFERENCES jobs(job_key),
        portal TEXT NOT NULL,
        run_id INTEGER REFERENCES search_runs(id),
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        steps_completed INTEGER NOT NULL DEFAULT 0,
        error_code TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_applications_created_status ON applications(created_at, status);

      CREATE TABLE IF NOT EXISTS application_answers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        application_id INTEGER NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
        step_index INTEGER NOT NULL,
        field_key TEXT NOT NULL,
        field_label TEXT NOT NULL,
        field_type TEXT NOT NULL,
        answer_value TEXT,
        confidence TEXT,
        reasoning TEXT,
        source TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS answer_cache (
        normalized_question TEXT PRIMARY KEY,
        field_type TEXT NOT NULL,
        answer_value TEXT NOT NULL,
        confirmed_by TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id INTEGER REFERENCES search_runs(id),
        level TEXT NOT NULL,
        code TEXT,
        message TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS kv_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS candidate_memory (
        fact_key TEXT PRIMARY KEY,
        fact_value TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'telegram',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS notified_not_applied (
        job_key TEXT PRIMARY KEY,
        reason TEXT NOT NULL,
        notified_at TEXT NOT NULL
      );
    `);
  }

  onApplicationShutdown(): void {
    try {
      this.db.close();
    } catch {
      // Ignorar si ya fue cerrada
    }
  }
}
