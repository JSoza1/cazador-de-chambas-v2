import { Injectable, Optional } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, resolve, sep } from 'node:path';
import dotenv from 'dotenv';
import {
  CandidateProfile,
  CandidateProfileSchema,
  EnvConfig,
  EnvConfigSchema,
  KeywordsConfig,
  KeywordsFileSchema,
  SearchEntry,
  SearchesFileSchema,
} from './config.schema.js';
import { AppError } from './errors.js';

/**
 * Estado actual de los archivos privados requeridos y opcionales dentro de private/.
 */
export interface PrivateFilesStatus {
  ready: boolean;
  missingRequired: string[];
  presentFiles: string[];
  optionalPdfPath?: string;
  hasOptionalPdf: boolean;
}

/**
 * Resultado devuelto al guardar y validar un archivo privado recibido por Telegram o CLI.
 */
export interface SavedPrivateFileResult {
  savedFileName: string;
  summary: string;
  status: PrivateFilesStatus;
}

const REQUIRED_PRIVATE_FILES = [
  'cv.md',
  'profile.json',
  'searches.json',
  'keywords.json',
] as const;

const MAX_PRIVATE_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB
const SAFE_PDF_FILENAME_REGEX = /^[a-zA-Z0-9._-]+\.pdf$/i;

/**
 * Paquete inmutable con los datos del candidato listos para evaluación por IA.
 * Incluye un policyHash determinístico para invalidar el caché solo cuando cambian CV, reglas o modelo.
 */
export interface CandidateBundle {
  cvText: string;
  profile: CandidateProfile;
  policyHash: string;
  cvPdfAbsolutePath?: string;
}

/**
 * Servicio central de configuración.
 * Carga y valida .env y los archivos privados del usuario (CV, perfil, búsquedas multi-portal y keywords).
 */
@Injectable()
export class ConfigService {
  public readonly env: EnvConfig;
  public readonly rootDir: string;

  constructor(
    @Optional() rootDir: string = process.cwd(),
    @Optional() rawEnv?: Record<string, string | undefined>,
  ) {
    this.rootDir = rootDir;
    if (!rawEnv) {
      dotenv.config({ path: resolve(rootDir, '.env'), quiet: true });
    }
    const envSource = rawEnv ?? process.env;
    const parsedEnv = EnvConfigSchema.safeParse(envSource);
    if (!parsedEnv.success) {
      const formattedIssues = parsedEnv.error.issues
        .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
        .join('; ');
      throw new AppError('CONFIG_INVALID', `Configuración .env inválida: ${formattedIssues}`);
    }
    if (parsedEnv.data.MIN_ACTION_DELAY_MS > parsedEnv.data.MAX_ACTION_DELAY_MS) {
      throw new AppError(
        'CONFIG_INVALID',
        'MIN_ACTION_DELAY_MS no puede ser mayor que MAX_ACTION_DELAY_MS',
      );
    }
    this.env = parsedEnv.data;
  }

  get dataDir(): string {
    return resolve(this.rootDir, this.env.DATA_DIR);
  }

  get privateDir(): string {
    return resolve(this.rootDir, this.env.PRIVATE_DIR);
  }

  get dbPath(): string {
    return resolve(this.dataDir, 'cazador.sqlite');
  }

  get browserProfileDir(): string {
    return resolve(this.dataDir, 'browser-profile');
  }

  /**
   * Lee y valida private/cv.md junto con private/profile.json, calculando el policyHash.
   */
  loadCandidateBundle(): CandidateBundle {
    const cvPath = resolve(this.privateDir, 'cv.md');
    const profilePath = resolve(this.privateDir, 'profile.json');

    if (!existsSync(cvPath)) {
      throw new AppError(
        'PRIVATE_FILE_MISSING',
        `Falta el archivo de CV en ${cvPath}. Copiá config/cv.example.md a private/cv.md y completalo.`,
      );
    }
    if (!existsSync(profilePath)) {
      throw new AppError(
        'PRIVATE_FILE_MISSING',
        `Falta el perfil del candidato en ${profilePath}. Copiá config/profile.example.json a private/profile.json y completalo.`,
      );
    }

    const cvText = readFileSync(cvPath, 'utf-8').trim();
    if (cvText.length < 50) {
      throw new AppError('CONFIG_INVALID', 'private/cv.md está vacío o demasiado corto.');
    }

    const rawProfile = this.parseJsonFile(profilePath, 'private/profile.json');
    const parsedProfile = CandidateProfileSchema.safeParse(rawProfile);
    if (!parsedProfile.success) {
      const formattedIssues = parsedProfile.error.issues
        .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
        .join('; ');
      throw new AppError('CONFIG_INVALID', `private/profile.json inválido: ${formattedIssues}`);
    }

    const profile = parsedProfile.data;
    const cvPdfAbsolutePath = profile.cvPdfPath
      ? resolve(this.privateDir, profile.cvPdfPath)
      : undefined;

    const policyHash = createHash('sha256')
      .update(
        JSON.stringify({
          model: this.env.LLM_MODEL,
          cvText,
          decisionRules: profile.decisionRules,
          experienceByTech: profile.experienceByTech,
          preferredWorkModes: profile.preferredWorkModes,
          englishLevel: profile.englishLevel,
          salaryExpectations: profile.salaryExpectations,
          workModeRules: profile.workModeRules,
        }),
      )
      .digest('hex')
      .slice(0, 16);

    return { cvText, profile, policyHash, cvPdfAbsolutePath };
  }

  /**
   * Carga las URLs de búsqueda multi-portal configuradas en private/searches.json.
   */
  loadSearches(): SearchEntry[] {
    const searchesPath = resolve(this.privateDir, 'searches.json');
    if (!existsSync(searchesPath)) {
      throw new AppError(
        'PRIVATE_FILE_MISSING',
        `Falta el archivo de búsquedas en ${searchesPath}. Copiá config/searches.example.json a private/searches.json.`,
      );
    }

    const rawSearches = this.parseJsonFile(searchesPath, 'private/searches.json');
    const parsedSearches = SearchesFileSchema.safeParse(rawSearches);
    if (!parsedSearches.success) {
      const formattedIssues = parsedSearches.error.issues
        .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
        .join('; ');
      throw new AppError('CONFIG_INVALID', `private/searches.json inválido: ${formattedIssues}`);
    }
    return parsedSearches.data.searches;
  }

  /**
   * Persiste cambios en private/searches.json (ej. activar/desactivar búsquedas desde Telegram).
   */
  saveSearches(searches: SearchEntry[]): void {
    const searchesPath = resolve(this.privateDir, 'searches.json');
    mkdirSync(this.privateDir, { recursive: true });
    writeFileSync(searchesPath, `${JSON.stringify({ searches }, null, 2)}\n`, 'utf-8');
  }

  /**
   * Carga y normaliza las listas de palabras clave (positivas, negativas e idioma)
   * desde private/keywords.json.
   */
  loadKeywords(): KeywordsConfig {
    const keywordsPath = resolve(this.privateDir, 'keywords.json');
    if (!existsSync(keywordsPath)) {
      throw new AppError(
        'PRIVATE_FILE_MISSING',
        `Falta el archivo de keywords en ${keywordsPath}. Copiá config/keywords.example.json a private/keywords.json.`,
      );
    }

    const rawKeywords = this.parseJsonFile(keywordsPath, 'private/keywords.json');
    const parsedKeywords = KeywordsFileSchema.safeParse(rawKeywords);
    if (!parsedKeywords.success) {
      const formattedIssues = parsedKeywords.error.issues
        .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
        .join('; ');
      throw new AppError('CONFIG_INVALID', `private/keywords.json inválido: ${formattedIssues}`);
    }

    const normalizeList = (terms: string[]) =>
      Array.from(new Set(terms.map((term) => term.trim().toLowerCase()).filter(Boolean)));

    return {
      positive: normalizeList(parsedKeywords.data.positive),
      negative: normalizeList(parsedKeywords.data.negative),
      language: normalizeList(parsedKeywords.data.language),
    };
  }

  /**
   * Persiste cambios dinámicos en private/keywords.json (ej. desde comandos de Telegram).
   */
  saveKeywords(keywords: KeywordsConfig): void {
    const keywordsPath = resolve(this.privateDir, 'keywords.json');
    mkdirSync(this.privateDir, { recursive: true });
    const normalizeList = (terms: string[]) =>
      Array.from(new Set(terms.map((term) => term.trim().toLowerCase()).filter(Boolean))).sort();

    const payload: KeywordsConfig = {
      positive: normalizeList(keywords.positive),
      negative: normalizeList(keywords.negative),
      language: normalizeList(keywords.language),
    };
    writeFileSync(keywordsPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf-8');
  }

  /**
   * Evalúa qué archivos privados obligatorios y opcionales están presentes en private/ sin lanzar excepciones.
   */
  getPrivateFilesStatus(): PrivateFilesStatus {
    const presentFiles: string[] = [];
    const missingRequired: string[] = [];

    for (const requiredFileName of REQUIRED_PRIVATE_FILES) {
      const fullPath = resolve(this.privateDir, requiredFileName);
      if (existsSync(fullPath)) {
        presentFiles.push(requiredFileName);
      } else {
        missingRequired.push(requiredFileName);
      }
    }

    let optionalPdfPath: string | undefined;
    let hasOptionalPdf = false;
    const profilePath = resolve(this.privateDir, 'profile.json');
    if (existsSync(profilePath)) {
      try {
        const parsedProfile = CandidateProfileSchema.safeParse(
          JSON.parse(readFileSync(profilePath, 'utf-8')),
        );
        if (parsedProfile.success && parsedProfile.data.cvPdfPath) {
          optionalPdfPath = parsedProfile.data.cvPdfPath;
          const pdfAbsolutePath = resolve(this.privateDir, optionalPdfPath);
          hasOptionalPdf = existsSync(pdfAbsolutePath);
          if (hasOptionalPdf) {
            presentFiles.push(basename(pdfAbsolutePath));
          }
        }
      } catch {
        // Si profile.json está corrupto, se reportará al cargarlo o reemplazarlo
      }
    }

    return {
      ready: missingRequired.length === 0,
      missingRequired,
      presentFiles,
      optionalPdfPath,
      hasOptionalPdf,
    };
  }

  /**
   * Valida estrictamente (lista blanca, defensa contra path traversal, límite de tamaño,
   * esquema Zod / firma mágica PDF) y persiste un archivo privado en private/.
   */
  saveValidatedPrivateFile(originalFileName: string, fileBuffer: Buffer): SavedPrivateFileResult {
    const trimmedName = originalFileName.trim();
    if (!trimmedName || trimmedName.includes('..') || trimmedName.includes('/') || trimmedName.includes('\\')) {
      throw new AppError(
        'CONFIG_INVALID',
        'Nombre de archivo inválido o no permitido por seguridad.',
      );
    }

    if (fileBuffer.byteLength === 0) {
      throw new AppError('CONFIG_INVALID', `El archivo "${trimmedName}" está vacío.`);
    }
    if (fileBuffer.byteLength > MAX_PRIVATE_UPLOAD_BYTES) {
      throw new AppError(
        'CONFIG_INVALID',
        `El archivo "${trimmedName}" supera el tamaño máximo permitido (10 MB).`,
      );
    }

    const normalizedLowerName = trimmedName.toLowerCase();
    const isPdf = SAFE_PDF_FILENAME_REGEX.test(trimmedName);
    const allowedTextFiles = new Set<string>(REQUIRED_PRIVATE_FILES);

    if (!allowedTextFiles.has(normalizedLowerName) && !isPdf) {
      throw new AppError(
        'CONFIG_INVALID',
        `Archivo "${trimmedName}" no permitido. Solo se aceptan: cv.md, profile.json, searches.json, keywords.json o un CV en formato .pdf.`,
      );
    }

    const targetFileName = isPdf ? trimmedName : normalizedLowerName;
    const targetAbsolutePath = resolve(this.privateDir, targetFileName);
    const expectedPrefix = `${this.privateDir}${sep}`;
    if (!targetAbsolutePath.startsWith(expectedPrefix)) {
      throw new AppError(
        'CONFIG_INVALID',
        'Ruta de destino fuera de la carpeta private/ bloqueada por seguridad.',
      );
    }

    let summary = '';

    if (isPdf) {
      const magicHeader = fileBuffer.subarray(0, 5).toString('ascii');
      if (magicHeader !== '%PDF-') {
        throw new AppError(
          'CONFIG_INVALID',
          `El archivo "${trimmedName}" no tiene un encabezado PDF válido (%PDF-).`,
        );
      }
      mkdirSync(this.privateDir, { recursive: true });
      writeFileSync(targetAbsolutePath, fileBuffer);
      summary = `PDF guardado (${Math.round(fileBuffer.byteLength / 1024)} KB).`;
    } else if (targetFileName === 'cv.md') {
      const textContent = fileBuffer.toString('utf-8').trim();
      if (textContent.length < 50) {
        throw new AppError(
          'CONFIG_INVALID',
          'cv.md es demasiado corto (mínimo 50 caracteres con tu experiencia/perfil).',
        );
      }
      mkdirSync(this.privateDir, { recursive: true });
      writeFileSync(targetAbsolutePath, `${textContent}\n`, 'utf-8');
      summary = `CV en markdown validado (${textContent.length} caracteres).`;
    } else if (targetFileName === 'profile.json') {
      const parsedJson = this.parseJsonBuffer(fileBuffer, targetFileName);
      const parsedProfile = CandidateProfileSchema.safeParse(parsedJson);
      if (!parsedProfile.success) {
        const formattedIssues = parsedProfile.error.issues
          .map((issue) => `${issue.path.join('.') || 'raíz'}: ${issue.message}`)
          .join('; ');
        throw new AppError('CONFIG_INVALID', `profile.json inválido: ${formattedIssues}`);
      }
      mkdirSync(this.privateDir, { recursive: true });
      writeFileSync(targetAbsolutePath, `${JSON.stringify(parsedProfile.data, null, 2)}\n`, 'utf-8');
      summary = `Perfil validado (${parsedProfile.data.fullName}).`;
    } else if (targetFileName === 'searches.json') {
      const parsedJson = this.parseJsonBuffer(fileBuffer, targetFileName);
      const parsedSearches = SearchesFileSchema.safeParse(parsedJson);
      if (!parsedSearches.success) {
        const formattedIssues = parsedSearches.error.issues
          .map((issue) => `${issue.path.join('.') || 'raíz'}: ${issue.message}`)
          .join('; ');
        throw new AppError('CONFIG_INVALID', `searches.json inválido: ${formattedIssues}`);
      }
      mkdirSync(this.privateDir, { recursive: true });
      writeFileSync(targetAbsolutePath, `${JSON.stringify(parsedSearches.data, null, 2)}\n`, 'utf-8');
      const activeCount = parsedSearches.data.searches.filter((entry) => entry.enabled).length;
      summary = `Búsquedas validadas (${activeCount}/${parsedSearches.data.searches.length} activas).`;
    } else if (targetFileName === 'keywords.json') {
      const parsedJson = this.parseJsonBuffer(fileBuffer, targetFileName);
      const parsedKeywords = KeywordsFileSchema.safeParse(parsedJson);
      if (!parsedKeywords.success) {
        const formattedIssues = parsedKeywords.error.issues
          .map((issue) => `${issue.path.join('.') || 'raíz'}: ${issue.message}`)
          .join('; ');
        throw new AppError('CONFIG_INVALID', `keywords.json inválido: ${formattedIssues}`);
      }
      mkdirSync(this.privateDir, { recursive: true });
      this.saveKeywords(parsedKeywords.data);
      summary = `Keywords validadas (+${parsedKeywords.data.positive.length} positivas / -${parsedKeywords.data.negative.length} negativas).`;
    }

    return {
      savedFileName: targetFileName,
      summary,
      status: this.getPrivateFilesStatus(),
    };
  }

  private parseJsonFile(filePath: string, displayName: string): unknown {
    try {
      return JSON.parse(readFileSync(filePath, 'utf-8'));
    } catch (error) {
      throw new AppError(
        'CONFIG_INVALID',
        `${displayName} no es un JSON válido: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private parseJsonBuffer(fileBuffer: Buffer, fileName: string): unknown {
    try {
      return JSON.parse(fileBuffer.toString('utf-8'));
    } catch (error) {
      throw new AppError(
        'CONFIG_INVALID',
        `${fileName} no es un JSON válido: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
