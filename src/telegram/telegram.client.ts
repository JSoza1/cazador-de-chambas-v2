import { Inject, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '../common/config.service.js';
import { AppError } from '../common/errors.js';
import { ConsoleLoggerService } from '../common/logger.js';

export interface TelegramMessageEntity {
  type: string;
  offset: number;
  length: number;
  url?: string;
}

export interface TelegramDocument {
  file_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

export interface TelegramMessage {
  message_id: number;
  chat: { id: number | string };
  text?: string;
  caption?: string;
  document?: TelegramDocument;
  entities?: TelegramMessageEntity[];
  reply_to_message?: {
    text?: string;
    entities?: TelegramMessageEntity[];
  };
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
}

export type FetchLike = typeof fetch;

const ANSI_ESCAPE_REGEX = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

/**
 * Limpia códigos ANSI de consola y escapa caracteres especiales para parse_mode=HTML de Telegram.
 */
export function escapeTelegramHtml(rawText: string): string {
  return rawText
    .replace(ANSI_ESCAPE_REGEX, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Cliente HTTP liviano para Telegram Bot API (sendMessage, getUpdates y downloadFile) sin dependencias externas.
 */
@Injectable()
export class TelegramClient {
  private readonly fetchFn: FetchLike;

  constructor(
    @Inject(ConfigService) private readonly config: ConfigService,
    @Inject(ConsoleLoggerService) private readonly logger: ConsoleLoggerService,
    @Optional() fetchFn?: FetchLike,
  ) {
    this.fetchFn = fetchFn ?? fetch;
  }

  get isConfigured(): boolean {
    return (
      this.config.env.TELEGRAM_BOT_TOKEN.trim().length > 0 &&
      this.config.env.TELEGRAM_CHAT_ID.trim().length > 0
    );
  }

  get authorizedChatId(): string {
    return this.config.env.TELEGRAM_CHAT_ID.trim();
  }

  private apiUrl(method: string): string {
    return `https://api.telegram.org/bot${this.config.env.TELEGRAM_BOT_TOKEN.trim()}/${method}`;
  }

  private fileDownloadUrl(remoteFilePath: string): string {
    return `https://api.telegram.org/file/bot${this.config.env.TELEGRAM_BOT_TOKEN.trim()}/${remoteFilePath}`;
  }

  /** Envía un mensaje HTML a Telegram dividiéndolo en bloques de hasta 4000 caracteres. */
  async sendMessage(htmlText: string, targetChatId?: string | number): Promise<boolean> {
    if (!this.isConfigured) return false;

    const chatId = String(targetChatId ?? this.authorizedChatId);
    const maxChunkLength = 4000;
    const chunks: string[] = [];

    for (let index = 0; index < htmlText.length; index += maxChunkLength) {
      chunks.push(htmlText.slice(index, index + maxChunkLength));
    }

    let allSucceeded = true;
    for (const chunk of chunks) {
      try {
        const response = await this.fetchFn(this.apiUrl('sendMessage'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: chatId,
            text: chunk,
            parse_mode: 'HTML',
            disable_web_page_preview: true,
          }),
          signal: AbortSignal.timeout(10000),
        });
        if (!response.ok) {
          const errorBody = (await response.text().catch(() => '')).slice(0, 200);
          this.logger.warn('Telegram', `Error HTTP ${response.status} enviando mensaje: ${errorBody}`);
          allSucceeded = false;
        }
      } catch (error) {
        this.logger.warn(
          'Telegram',
          `No se pudo enviar mensaje a Telegram: ${error instanceof Error ? error.message : String(error)}`,
        );
        allSucceeded = false;
      }
    }
    return allSucceeded;
  }

  /** Consulta actualizaciones pendientes de Telegram mediante long/short polling desde el último offset. */
  async getUpdates(offset: number): Promise<TelegramUpdate[]> {
    if (!this.isConfigured) return [];
    try {
      const response = await this.fetchFn(
        `${this.apiUrl('getUpdates')}?offset=${offset}&timeout=0`,
        { method: 'GET', signal: AbortSignal.timeout(10000) },
      );
      if (!response.ok) return [];
      const payload = (await response.json()) as { ok?: boolean; result?: TelegramUpdate[] };
      if (!payload.ok || !Array.isArray(payload.result)) return [];
      return payload.result;
    } catch (error) {
      this.logger.debug(
        'Telegram',
        `Fallo temporal en getUpdates: ${error instanceof Error ? error.message : String(error)}`,
      );
      return [];
    }
  }

  /** Descarga un archivo adjunto enviado por el chat autorizado mediante `getFile` + API de archivos. */
  async downloadFile(fileId: string): Promise<Buffer> {
    if (!this.isConfigured) {
      throw new AppError('CONFIG_INVALID', 'Telegram no está configurado para descargar archivos.');
    }
    const metaResponse = await this.fetchFn(
      `${this.apiUrl('getFile')}?file_id=${encodeURIComponent(fileId)}`,
      { method: 'GET', signal: AbortSignal.timeout(15000) },
    );
    if (!metaResponse.ok) {
      throw new AppError(
        'UNKNOWN_ERROR',
        `Telegram getFile falló con estado HTTP ${metaResponse.status}.`,
      );
    }
    const metaPayload = (await metaResponse.json()) as {
      ok?: boolean;
      result?: { file_path?: string };
    };
    const remoteFilePath = metaPayload.result?.file_path;
    if (!metaPayload.ok || !remoteFilePath) {
      throw new AppError(
        'UNKNOWN_ERROR',
        'Telegram no devolvió una ruta de descarga válida para el archivo adjunto.',
      );
    }
    const binaryResponse = await this.fetchFn(this.fileDownloadUrl(remoteFilePath), {
      method: 'GET',
      signal: AbortSignal.timeout(30000),
    });
    if (!binaryResponse.ok) {
      throw new AppError(
        'UNKNOWN_ERROR',
        `No se pudo descargar el archivo desde Telegram (HTTP ${binaryResponse.status}).`,
      );
    }
    const arrayBuffer = await binaryResponse.arrayBuffer();
    return Buffer.from(arrayBuffer);
  }

  /** Valida las credenciales de Telegram enviando un mensaje de prueba al chat autorizado. */
  async testConnection(): Promise<void> {
    if (!this.isConfigured) {
      throw new AppError(
        'CONFIG_INVALID',
        'Falta configurar TELEGRAM_BOT_TOKEN y TELEGRAM_CHAT_ID en .env.',
      );
    }
    const sent = await this.sendMessage(
      '✅ <b>cazador-de-chambas-v2 conectado</b>\nTelegram está configurado y listo para recibir alertas y comandos.',
    );
    if (!sent) {
      throw new AppError(
        'UNKNOWN_ERROR',
        'Telegram rechazó el mensaje de prueba. Verificá TELEGRAM_BOT_TOKEN y TELEGRAM_CHAT_ID en .env.',
      );
    }
  }
}
