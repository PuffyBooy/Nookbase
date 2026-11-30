import { z } from 'zod';

/** Shared by cloud.ts (M22) and cloud-providers.ts (M33). */

export const CLOUD_ERRORS = [
  'Zugangsdaten ungültig',
  'Keine Berechtigung in der Ressourcengruppe',
  'Ressourcengruppe nicht gefunden',
  'Größe in der Region nicht verfügbar',
  'Kontingent der Region erschöpft',
  'Azure nicht erreichbar',
  'Zeitüberschreitung',
  'Unerwartete Antwort von Azure',
  'Zugangsdaten nicht lesbar, bitte neu eintragen',
  'Agent hat sich nicht gemeldet',
  // M33: other providers (generic texts).
  'Anbieter nicht erreichbar',
  'Unerwartete Antwort des Anbieters',
  'Keine Berechtigung beim Anbieter',
  'Kein passendes Ubuntu-Image gefunden',
  'Keine Kapazität beim Anbieter',
  'Löschen beim Anbieter hängt fest',
] as const;
export type CloudErrorText = (typeof CLOUD_ERRORS)[number];

export const HOURS_PER_MONTH = 730;

export const cloudCostSchema = z.strictObject({
  /** VM running: compute + disk + IP, per hour. */
  runningEurPerHour: z.number().nonnegative(),
  /** Deallocated: disk + IP only, per month. */
  sleepingEurPerMonth: z.number().nonnegative(),
  /** If it ran all month (730 h). */
  fullMonthEur: z.number().nonnegative(),
  /** 'live': Azure Retail Prices API, 'estimate': built-in table. */
  source: z.enum(['live', 'estimate']),
});
export type CloudCost = z.infer<typeof cloudCostSchema>;
