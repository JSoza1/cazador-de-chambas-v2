import { Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { ConfigService } from '../common/config.service.js';
import { StorageRepository } from '../storage/storage.repository.js';

const SCHEDULE_STATE_KEY = 'daemon_schedule_json';

export const ScheduleConfigSchema = z.object({
  mode: z.enum(['interval', 'daily_times']),
  intervalMinutes: z.number().int().min(10).max(1440).default(360),
  dailyTimes: z
    .array(z.string().regex(/^([01]\d|2[0-3]):([0-5]\d)$/, 'Formato horario esperado HH:MM'))
    .default([]),
});

export type ScheduleConfig = z.infer<typeof ScheduleConfigSchema>;

/**
 * Administra la programación de búsquedas automáticas del daemon en SQLite (kv_state).
 * Soporta dos modos excluyentes: intervalo en minutos o horarios fijos diarios (HH:MM).
 */
@Injectable()
export class TelegramScheduleService {
  constructor(
    @Inject(ConfigService) private readonly config: ConfigService,
    @Inject(StorageRepository) private readonly storage: StorageRepository,
  ) {}

  /** Recupera la agenda guardada en SQLite o devuelve el intervalo por defecto del `.env`. */
  getSchedule(): ScheduleConfig {
    const raw = this.storage.getState(SCHEDULE_STATE_KEY);
    if (!raw) {
      return {
        mode: 'interval',
        intervalMinutes: this.config.env.SEARCH_INTERVAL_MINUTES,
        dailyTimes: [],
      };
    }
    try {
      const parsed = ScheduleConfigSchema.safeParse(JSON.parse(raw));
      if (parsed.success) return parsed.data;
    } catch {
      // Fallback al default si el JSON guardado estuviera corrupto
    }
    return {
      mode: 'interval',
      intervalMinutes: this.config.env.SEARCH_INTERVAL_MINUTES,
      dailyTimes: [],
    };
  }

  /** Normaliza (sin duplicados y ordenados) y persiste la nueva programación en SQLite. */
  saveSchedule(nextSchedule: ScheduleConfig): ScheduleConfig {
    const normalized: ScheduleConfig = {
      mode: nextSchedule.mode,
      intervalMinutes: nextSchedule.intervalMinutes,
      dailyTimes: Array.from(new Set(nextSchedule.dailyTimes)).sort(),
    };
    this.storage.setState(SCHEDULE_STATE_KEY, JSON.stringify(normalized));
    return normalized;
  }

  /** Devuelve una descripción legible en español de la programación activa. */
  describeSchedule(): string {
    const schedule = this.getSchedule();
    if (schedule.mode === 'daily_times' && schedule.dailyTimes.length > 0) {
      return `Horarios fijos diarios: ${schedule.dailyTimes.join(', ')}`;
    }
    return `Cada ${schedule.intervalMinutes} minutos`;
  }

  /** Evalúa si en el minuto actual corresponde iniciar una búsqueda automática según el modo activo. */
  isDueNow(
    lastRunTimestampMs: number | null,
    lastDailySlotKey: string | null,
  ): { due: boolean; slotKey: string | null } {
    const schedule = this.getSchedule();
    const now = new Date();

    if (schedule.mode === 'daily_times' && schedule.dailyTimes.length > 0) {
      const hh = String(now.getHours()).padStart(2, '0');
      const mm = String(now.getMinutes()).padStart(2, '0');
      const currentHHMM = `${hh}:${mm}`;
      const todayDate = now.toISOString().slice(0, 10);
      const currentSlot = `${todayDate}@${currentHHMM}`;

      if (schedule.dailyTimes.includes(currentHHMM) && lastDailySlotKey !== currentSlot) {
        return { due: true, slotKey: currentSlot };
      }
      return { due: false, slotKey: null };
    }

    if (lastRunTimestampMs === null) {
      return { due: true, slotKey: null };
    }
    const elapsedMs = Date.now() - lastRunTimestampMs;
    return {
      due: elapsedMs >= schedule.intervalMinutes * 60 * 1000,
      slotKey: null,
    };
  }
}
