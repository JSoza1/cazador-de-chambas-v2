import { z } from 'zod';

/**
 * Portales de empleo soportados actualmente por Cazador de Chambas V2.
 */
export const PortalIdSchema = z.enum(['computrabajo', 'bumeran', 'indeed']);
export type PortalId = z.infer<typeof PortalIdSchema>;

export const ApplyModeSchema = z.enum(['dry-run', 'fill-and-pause', 'auto-submit']);
export type ApplyMode = z.infer<typeof ApplyModeSchema>;

const BooleanEnvSchema = z
  .union([z.boolean(), z.string()])
  .transform((value) => {
    if (typeof value === 'boolean') return value;
    const normalized = value.trim().toLowerCase();
    return normalized === 'true' || normalized === '1' || normalized === 'yes';
  });

/**
 * Esquema estricto de validación para las variables de entorno (.env / Dokploy).
 */
export const EnvConfigSchema = z.object({
  LLM_BASE_URL: z.string().url().default('https://integrate.api.nvidia.com/v1'),
  LLM_API_KEY: z.string().default(''),
  LLM_MODEL: z.string().min(1).default('nvidia/nemotron-3.5-super-vl-120b-a12b'),
  LLM_TIMEOUT_MS: z.coerce.number().int().min(5000).max(180000).default(60000),
  LLM_TEMPERATURE: z.coerce.number().min(0).max(1).default(0.2),
  LLM_MAX_TOKENS: z.coerce.number().int().min(256).max(16384).default(8192),
  LLM_USE_JSON_MODE: BooleanEnvSchema.default(false),

  HEADLESS: BooleanEnvSchema.default(false),
  APPLY_MODE: ApplyModeSchema.default('dry-run'),

  MAX_APPLICATIONS_PER_RUN: z.coerce.number().int().min(1).max(100).default(10),
  MAX_APPLICATIONS_PER_DAY: z.coerce.number().int().min(1).max(200).default(30),
  MIN_ACTION_DELAY_MS: z.coerce.number().int().min(200).max(30000).default(1200),
  MAX_ACTION_DELAY_MS: z.coerce.number().int().min(400).max(60000).default(3500),
  SEARCH_INTERVAL_MINUTES: z.coerce.number().int().min(10).max(1440).default(360),

  DATA_DIR: z.string().min(1).default('.data'),
  PRIVATE_DIR: z.string().min(1).default('private'),

  TELEGRAM_BOT_TOKEN: z.string().default(''),
  TELEGRAM_CHAT_ID: z.string().default(''),
  TELEGRAM_POLL_INTERVAL_MS: z.coerce.number().int().min(1000).max(60000).default(5000),
});

export type EnvConfig = z.infer<typeof EnvConfigSchema>;

const SalaryRangeSchema = z.object({
  min: z.number().nonnegative(),
  desired: z.number().nonnegative(),
  period: z.enum(['monthly', 'annual']).default('monthly'),
});

/**
 * Perfil estructurado del candidato leído desde private/profile.json.
 */
export const CandidateProfileSchema = z.object({
  fullName: z.string().min(2),
  email: z.string().email(),
  phone: z.string().min(6),
  city: z.string().min(2),
  country: z.string().min(2),
  linkedinUrl: z.string().url().optional(),
  githubUrl: z.string().url().optional(),
  portfolioUrl: z.string().url().optional(),
  yearsOfExperienceTotal: z.number().min(0).max(50),
  experienceByTech: z.record(z.string(), z.number().min(0).max(40)).default({}),
  englishLevel: z.string().min(2),
  salaryExpectations: z.object({
    ARS: SalaryRangeSchema,
    USD: SalaryRangeSchema,
    EUR: SalaryRangeSchema,
  }),
  noticePeriodDays: z.number().int().min(0).max(180).default(0),
  workAuthorization: z.string().min(2),
  willingToRelocate: z.boolean().default(false),
  preferredWorkModes: z.array(z.enum(['remote', 'hybrid', 'onsite'])).min(1),
  allowedHybridLocations: z.array(z.string().min(2)).default([]),
  workModeRules: z.string().optional(),
  decisionRules: z.object({
    mustMatch: z.array(z.string()).default([]),
    dealBreakers: z.array(z.string()).default([]),
    minAiScore: z.number().int().min(0).max(100).default(65),
  }),
  extraFaq: z.record(z.string(), z.string()).default({}),
  cvPdfPath: z.string().optional(),
});

export type CandidateProfile = z.infer<typeof CandidateProfileSchema>;

/**
 * Definición de cada búsqueda configurada en private/searches.json.
 */
export const SearchEntrySchema = z.object({
  id: z.string().min(1),
  portal: PortalIdSchema,
  name: z.string().min(1),
  url: z.string().url(),
  enabled: z.boolean().default(true),
  maxPages: z.number().int().min(1).max(30).default(5),
});

export type SearchEntry = z.infer<typeof SearchEntrySchema>;

export const SearchesFileSchema = z.object({
  searches: z.array(SearchEntrySchema).min(1),
});

/**
 * Listas editables de filtros locales en private/keywords.json.
 */
export const KeywordsFileSchema = z.object({
  positive: z.array(z.string().min(1)).default([]),
  negative: z.array(z.string().min(1)).default([]),
  language: z.array(z.string().min(1)).default([]),
});

export type KeywordsConfig = z.infer<typeof KeywordsFileSchema>;
