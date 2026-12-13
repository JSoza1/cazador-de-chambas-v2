import { Injectable } from '@nestjs/common';
import { sanitizeMessage } from './errors.js';

/**
 * Logger de consola estructurado con timestamps locales, emojis y sanitización automática de secretos.
 */
@Injectable()
export class ConsoleLoggerService {
  private formatTimestamp(): string {
    return new Date().toLocaleTimeString('es-AR', { hour12: false });
  }

  info(scope: string, message: string): void {
    console.log(`[${this.formatTimestamp()}] ℹ️  [${scope}] ${sanitizeMessage(message)}`);
  }

  success(scope: string, message: string): void {
    console.log(`[${this.formatTimestamp()}] ✅ [${scope}] ${sanitizeMessage(message)}`);
  }

  warn(scope: string, message: string): void {
    console.warn(`[${this.formatTimestamp()}] ⚠️  [${scope}] ${sanitizeMessage(message)}`);
  }

  error(scope: string, message: string, code?: string): void {
    const codePart = code ? `(${code}) ` : '';
    console.error(`[${this.formatTimestamp()}] ❌ [${scope}] ${codePart}${sanitizeMessage(message)}`);
  }

  debug(scope: string, message: string): void {
    if (process.env.DEBUG === 'true') {
      console.log(`[${this.formatTimestamp()}] 🐛 [${scope}] ${sanitizeMessage(message)}`);
    }
  }
}
