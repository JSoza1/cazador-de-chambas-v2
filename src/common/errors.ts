/**
 * Catálogo centralizado de códigos de error estructurados del sistema.
 * Permite diagnosticar fallos de IA, portales, configuración o base de datos
 * sin exponer secretos en consola ni en la tabla de eventos.
 */
export type ErrorCode =
  | 'CONFIG_INVALID'
  | 'PRIVATE_FILE_MISSING'
  | 'LLM_AUTH_ERROR'
  | 'LLM_RATE_LIMIT'
  | 'LLM_TIMEOUT'
  | 'LLM_NETWORK_ERROR'
  | 'LLM_API_ERROR'
  | 'LLM_INVALID_JSON'
  | 'LLM_SCHEMA_MISMATCH'
  | 'PORTAL_AUTH_REQUIRED'
  | 'PORTAL_CHALLENGE'
  | 'PORTAL_SELECTOR_EMPTY'
  | 'PORTAL_UNSUPPORTED'
  | 'APPLY_UNAVAILABLE'
  | 'APPLY_NEEDS_HUMAN'
  | 'APPLY_VALIDATION_ERROR'
  | 'DB_ERROR'
  | 'UNKNOWN_ERROR';

/**
 * Enmascara tokens y API keys antes de mostrar o persistir mensajes de error.
 */
export function sanitizeMessage(rawMessage: string): string {
  return rawMessage
    .replace(/nvapi-[A-Za-z0-9_-]+/g, 'nvapi-[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/sk-[A-Za-z0-9_-]+/g, 'sk-[REDACTED]')
    .replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot[REDACTED]');
}

/**
 * Error de dominio con código tipado y mensaje sanitizado.
 */
export class AppError extends Error {
  public readonly code: ErrorCode;
  public readonly details?: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(sanitizeMessage(message));
    this.name = 'AppError';
    this.code = code;
    this.details = details;
  }
}

/**
 * Normaliza cualquier excepción capturada en un AppError estructurado.
 */
export function toAppError(error: unknown, fallbackCode: ErrorCode = 'UNKNOWN_ERROR'): AppError {
  if (error instanceof AppError) {
    return error;
  }
  if (error instanceof Error) {
    return new AppError(fallbackCode, error.message);
  }
  return new AppError(fallbackCode, String(error));
}
