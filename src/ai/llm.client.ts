import { Inject, Injectable, Optional } from '@nestjs/common';
import { z } from 'zod';
import { ConfigService } from '../common/config.service.js';
import { AppError } from '../common/errors.js';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface LlmCompletionOptions {
  temperature?: number;
  maxTokens?: number;
  retries?: number;
}

export type FetchLike = typeof fetch;

/**
 * Extrae el primer objeto JSON válido desde la salida textual del modelo,
 * eliminando bloques <think>...</think> y fences ```json ... ```.
 */
export function extractJsonString(rawContent: string): string {
  const withoutThinkBlocks = rawContent.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const markdownFenceMatch = withoutThinkBlocks.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (markdownFenceMatch ? markdownFenceMatch[1] : withoutThinkBlocks)?.trim() ?? '';

  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
    return candidate.slice(firstBrace, lastBrace + 1);
  }
  return candidate;
}

/**
 * Cliente HTTP OpenAI-compatible para proveedores de IA (NVIDIA NIM, Ollama, LM Studio, OpenAI, Gemini, etc.).
 * Incluye reintentos con backoff ante rate-limit (429) o errores 5xx, y validación estricta con Zod 4.
 */
@Injectable()
export class LlmClient {
  private readonly fetchFn: FetchLike;

  constructor(
    @Inject(ConfigService) private readonly config: ConfigService,
    @Optional() fetchFn?: FetchLike,
  ) {
    this.fetchFn = fetchFn ?? fetch;
  }

  /**
   * Envía mensajes al endpoint /chat/completions y valida la respuesta JSON contra un esquema Zod.
   */
  async completeJson<T>(
    messages: ChatMessage[],
    schema: z.ZodType<T>,
    options: LlmCompletionOptions = {},
  ): Promise<T> {
    const baseUrl = this.config.env.LLM_BASE_URL.replace(/\/+$/, '');
    const endpoint = `${baseUrl}/chat/completions`;
    const isLocalHost =
      baseUrl.startsWith('http://localhost') || baseUrl.startsWith('http://127.0.0.1');

    if (!this.config.env.LLM_API_KEY && !isLocalHost) {
      throw new AppError(
        'LLM_AUTH_ERROR',
        'Falta LLM_API_KEY en .env para conectar con el proveedor de IA.',
      );
    }

    const maxRetries = options.retries ?? 2;
    let lastError: AppError | null = null;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
        };
        if (this.config.env.LLM_API_KEY) {
          headers.Authorization = `Bearer ${this.config.env.LLM_API_KEY}`;
        }

        const requestBody: Record<string, unknown> = {
          model: this.config.env.LLM_MODEL,
          messages,
          temperature: options.temperature ?? this.config.env.LLM_TEMPERATURE,
          max_tokens: options.maxTokens ?? this.config.env.LLM_MAX_TOKENS,
          stream: false,
        };
        if (this.config.env.LLM_USE_JSON_MODE) {
          requestBody.response_format = { type: 'json_object' };
        }

        const response = await this.fetchFn(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify(requestBody),
          signal: AbortSignal.timeout(this.config.env.LLM_TIMEOUT_MS),
        });

        if (response.status === 401 || response.status === 403) {
          throw new AppError(
            'LLM_AUTH_ERROR',
            `Credenciales rechazadas por el proveedor de IA (HTTP ${response.status}).`,
          );
        }

        if (response.status === 429) {
          const retryDelayMs = 2000 * (attempt + 1);
          lastError = new AppError(
            'LLM_RATE_LIMIT',
            `Límite de peticiones alcanzado en el proveedor de IA (HTTP 429).`,
          );
          if (attempt < maxRetries) {
            await new Promise((resolvePromise) => setTimeout(resolvePromise, retryDelayMs));
            continue;
          }
          throw lastError;
        }

        if (!response.ok) {
          const bodySnippet = (await response.text().catch(() => '')).slice(0, 300);
          lastError = new AppError(
            'LLM_API_ERROR',
            `Error HTTP ${response.status} del proveedor de IA: ${bodySnippet}`,
          );
          if (response.status >= 500 && attempt < maxRetries) {
            await new Promise((resolvePromise) => setTimeout(resolvePromise, 1500 * (attempt + 1)));
            continue;
          }
          throw lastError;
        }

        const payload = (await response.json()) as {
          choices?: Array<{
            finish_reason?: string;
            message?: { content?: string | null; reasoning_content?: string | null };
          }>;
        };

        const firstChoice = payload.choices?.[0];
        const rawContent = firstChoice?.message?.content ?? '';

        if (!rawContent.trim() && firstChoice?.finish_reason === 'length') {
          throw new AppError(
            'LLM_INVALID_JSON',
            'El modelo agotó LLM_MAX_TOKENS durante el razonamiento interno sin emitir respuesta. Aumentá LLM_MAX_TOKENS en .env.',
          );
        }

        const jsonText = extractJsonString(rawContent);
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(jsonText);
        } catch {
          if (firstChoice?.finish_reason === 'length') {
            throw new AppError(
              'LLM_INVALID_JSON',
              'La respuesta JSON se cortó por LLM_MAX_TOKENS. Aumentá LLM_MAX_TOKENS en .env.',
            );
          }
          throw new AppError(
            'LLM_INVALID_JSON',
            `El modelo no devolvió JSON parseable. Fragmento: ${rawContent.slice(0, 180)}`,
          );
        }

        const validated = schema.safeParse(parsedJson);
        if (!validated.success) {
          const issues = validated.error.issues
            .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
            .join('; ');
          throw new AppError(
            'LLM_SCHEMA_MISMATCH',
            `El JSON del modelo no cumple el esquema esperado: ${issues}`,
          );
        }

        return validated.data;
      } catch (error) {
        if (error instanceof AppError) {
          if (error.code === 'LLM_AUTH_ERROR' || error.code === 'LLM_SCHEMA_MISMATCH') {
            throw error;
          }
          lastError = error;
        } else if (error instanceof Error && error.name === 'TimeoutError') {
          lastError = new AppError(
            'LLM_TIMEOUT',
            `Timeout (${this.config.env.LLM_TIMEOUT_MS}ms) esperando respuesta del proveedor de IA.`,
          );
        } else {
          lastError = new AppError(
            'LLM_NETWORK_ERROR',
            `Error de red consultando proveedor de IA: ${error instanceof Error ? error.message : String(error)}`,
          );
        }

        if (attempt >= maxRetries) {
          throw lastError;
        }
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 1200 * (attempt + 1)));
      }
    }

    throw lastError ?? new AppError('UNKNOWN_ERROR', 'Fallo desconocido al invocar el proveedor de IA.');
  }

  /**
   * Prueba conectividad y capacidad de salida JSON del modelo configurado.
   */
  async testConnection(): Promise<{ model: string; reply: string }> {
    const TestResponseSchema = z.object({
      status: z.string(),
      message: z.string(),
    });

    const result = await this.completeJson(
      [
        { role: 'system', content: 'Respondé únicamente con JSON válido sin texto extra.' },
        { role: 'user', content: 'Devolvé {"status":"ok","message":"modelo listo"}' },
      ],
      TestResponseSchema,
      { temperature: 0, maxTokens: 1024, retries: 1 },
    );

    return { model: this.config.env.LLM_MODEL, reply: result.message };
  }
}
