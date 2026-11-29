import { z } from 'zod';

/**
 * M24 "Gameserver interaktiv": settings as a form (template.json `settings[]`),
 * live changes over RCON with fixed per-template commands, config files written
 * by the agent through the allowlisted action game.config.set, and stage-1 game
 * suggestions (fixed rules, no AI).
 *
 * Nothing in here lets a value reach RCON or a config file unchecked: every
 * setting has a type, a range or option list, and text values have a strict
 * character set (no quotes, no `;`, no backslash, no `=`, no line breaks).
 */

// ---- config files on the agent ------------------------------------------------------------

/** Config files below the game's data folder the agent may read and write. */
export const GAME_CONFIG_FILES = ['server.properties'] as const;
export const gameConfigFileSchema = z.enum(GAME_CONFIG_FILES);
export type GameConfigFile = z.infer<typeof gameConfigFileSchema>;

/**
 * server.properties keys a setting may write. Keys the image manages from the
 * environment (max-players, white-list, online-mode), anything with RCON,
 * query, ports, addresses or passwords is not on the list and is refused by the
 * template loader and by the agent.
 */
export const SERVER_PROPERTIES_KEYS = [
  'difficulty',
  'pvp',
  'view-distance',
  'simulation-distance',
  'motd',
  'spawn-protection',
  'allow-flight',
  'allow-nether',
  'spawn-monsters',
  'spawn-npcs',
  'spawn-animals',
  'gamemode',
  'force-gamemode',
  'hardcore',
  'player-idle-timeout',
  'enforce-whitelist',
] as const;
export const serverPropertyKeySchema = z.enum(SERVER_PROPERTIES_KEYS);
export type ServerPropertyKey = z.infer<typeof serverPropertyKeySchema>;

/**
 * A value that may go into a config file: letters (any script), digits, space
 * and . , : ! ? ( ) _ + * # § & @ % / -. No quotes, `;`, backslash, `=`, `$`,
 * braces, angle brackets or control characters (so no line break).
 */
export const SETTING_TEXT_RE = /^[\p{L}\p{N} .,:!?()_+*#§&@%/-]*$/u;
export const configValueSchema = z.string().max(100).regex(SETTING_TEXT_RE);

/** game.config.read result: only the requested keys, a missing key is left out. */
export const gameConfigReadDataSchema = z.strictObject({
  exists: z.boolean(),
  values: z.record(z.string().max(48), z.string().max(400)),
});
export type GameConfigReadData = z.infer<typeof gameConfigReadDataSchema>;

/** game.config.set result: the keys that were written. */
export const gameConfigSetDataSchema = z.strictObject({
  written: z.array(z.string().max(48)).max(20),
});
export type GameConfigSetData = z.infer<typeof gameConfigSetDataSchema>;

// ---- template.json settings[] ---------------------------------------------------------------

/** Setting key, e.g. `view-distance`, `keepInventory`, `max-players`. */
export const settingKeySchema = z.string().regex(/^[a-z][A-Za-z0-9-]{0,47}$/);
const envKeySchema = z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/);
const gameruleSchema = z.string().regex(/^[a-z][A-Za-z0-9_]{1,47}$/);
/** Option values of a select (also what goes into RCON). */
const optionSchema = z.string().regex(/^[a-z0-9_-]{1,20}$/);

/**
 * RCON command template of a live setting, `{value}` at the end is replaced by
 * the checked value (`difficulty {value}`, `gamerule keepInventory {value}`).
 */
export const rconTemplateSchema = z
  .string()
  .max(60)
  .regex(/^[a-z][A-Za-z0-9_ -]*\{value\}$/);

export const settingTargetSchema = z.discriminatedUnion('kind', [
  /** A key of a config file below the data folder (written by game.config.set). */
  z.strictObject({
    kind: z.literal('properties'),
    file: gameConfigFileSchema,
    key: serverPropertyKeySchema,
  }),
  /** A template field (compose environment): written with compose.write, applies on restart. */
  z.strictObject({ kind: z.literal('field'), field: envKeySchema }),
  /**
   * A Minecraft game rule (stored in the world): only live over RCON, read with
   * `gamerule <name>`. `rule` is the name before 1.21.11 (`keepInventory`),
   * `modernRule` the name from 1.21.11 on (`keep_inventory`), null when the rule
   * has no plain successor there. The core picks by the server's version.
   */
  z.strictObject({
    kind: z.literal('gamerule'),
    rule: gameruleSchema,
    modernRule: gameruleSchema.nullable(),
  }),
]);
export type SettingTarget = z.infer<typeof settingTargetSchema>;

export const settingLiveSchema = z.union([
  z.literal('restart'),
  z.strictObject({
    rcon: rconTemplateSchema,
    /** Maps the value to the RCON word, e.g. {"true": "on", "false": "off"} for `whitelist`. */
    values: z.record(z.string().max(20), optionSchema).optional(),
  }),
]);
export type SettingLive = z.infer<typeof settingLiveSchema>;

const settingBase = {
  key: settingKeySchema,
  label: z.string().min(1).max(60),
  /** German, one or two sentences. */
  description: z.string().min(1).max(300),
  /** Section in the form, e.g. "Welt", "Spieler", "Spielregeln". */
  group: z.string().min(1).max(40),
  target: settingTargetSchema,
  live: settingLiveSchema,
  /** Changing it needs a fresh TOTP (e.g. switching the whitelist off). */
  stepUp: z.boolean().optional(),
};

export const gameSettingSchema = z.discriminatedUnion('type', [
  z.strictObject({ ...settingBase, type: z.literal('boolean'), default: z.boolean() }),
  z.strictObject({
    ...settingBase,
    type: z.literal('number'),
    default: z.number().int(),
    min: z.number().int(),
    max: z.number().int(),
  }),
  z.strictObject({
    ...settingBase,
    type: z.literal('select'),
    options: z.array(optionSchema).min(1).max(20),
    /** German label per option, same order as options. */
    optionLabels: z.array(z.string().min(1).max(40)).max(20).optional(),
    default: optionSchema,
  }),
  z.strictObject({
    ...settingBase,
    type: z.literal('text'),
    default: z.string().max(100).regex(SETTING_TEXT_RE),
    maxLength: z.number().int().min(1).max(100),
  }),
]);
export type GameSetting = z.infer<typeof gameSettingSchema>;

export const settingValueSchema = z.union([z.string().max(100), z.number(), z.boolean()]);
export type SettingValue = z.infer<typeof settingValueSchema>;

/** Why a setting cannot be used right now (German, shown next to it). */
export type SettingUnavailable = string;

/**
 * Checks a value against its setting. Returns the normalized value or null.
 * Used by the core before anything goes to RCON or the agent, and by the web form.
 */
export function checkSettingValue(s: GameSetting, v: unknown): SettingValue | null {
  switch (s.type) {
    case 'boolean':
      return typeof v === 'boolean' ? v : null;
    case 'number':
      return typeof v === 'number' && Number.isInteger(v) && v >= s.min && v <= s.max ? v : null;
    case 'select':
      return typeof v === 'string' && s.options.includes(v) ? v : null;
    case 'text':
      return typeof v === 'string' && [...v].length <= s.maxLength && SETTING_TEXT_RE.test(v)
        ? v
        : null;
  }
}

/** The value as written into a config file or RCON (`true`, `12`, `hard`). */
export function settingValueText(v: SettingValue): string {
  return typeof v === 'boolean' ? (v ? 'true' : 'false') : String(v);
}

/**
 * Parses a config file or RCON text into the setting's type; null when it does
 * not fit (shown as "unbekannt").
 */
export function parseSettingValue(s: GameSetting, text: string): SettingValue | null {
  const t = text.trim();
  switch (s.type) {
    case 'boolean':
      return t === 'true' ? true : t === 'false' ? false : null;
    case 'number': {
      if (!/^-?\d{1,9}$/.test(t)) return null;
      return Number(t);
    }
    case 'select':
      return s.options.includes(t) ? t : null;
    case 'text':
      return checkSettingValue(s, t);
  }
}

// ---- API ------------------------------------------------------------------------------------

export const gameSettingSourceSchema = z.enum(['file', 'field', 'rcon', 'none']);

export const gameSettingViewSchema = z.strictObject({
  setting: gameSettingSchema,
  /** Current value; null while it cannot be read (agent offline, game stopped, file missing). */
  value: settingValueSchema.nullable(),
  source: gameSettingSourceSchema,
  /** The change takes effect at once (RCON) while the game runs. */
  liveNow: z.boolean(),
  /** Saved, but the running game still uses the old value ("wirkt nach Neustart"). */
  pending: z.boolean(),
  /** German reason when the setting cannot be changed now, e.g. "Nur bei laufendem Server". */
  unavailable: z.string().max(200).nullable(),
});
export type GameSettingView = z.infer<typeof gameSettingViewSchema>;

// GET /api/games/:id/settings
export const gameSettingsResponseSchema = z.strictObject({
  settings: z.array(gameSettingViewSchema).max(60),
  running: z.boolean(),
  agentOnline: z.boolean(),
  /** Some saved values wait for a restart. */
  restartNeeded: z.boolean(),
});
export type GameSettingsResponse = z.infer<typeof gameSettingsResponseSchema>;

// PUT /api/games/:id/settings { values } -> results + view
export const gameSettingsUpdateRequestSchema = z.strictObject({
  values: z
    .record(settingKeySchema, settingValueSchema)
    .refine((v) => Object.keys(v).length >= 1 && Object.keys(v).length <= 20, {
      message: '1 to 20 settings',
    }),
});

export const gameSettingResultSchema = z.strictObject({
  key: settingKeySchema,
  /** live: active now (RCON); restart: saved, active after the next (re)start. */
  applied: z.enum(['live', 'restart']),
  /** German note, e.g. "Wirkt nach Neustart" or "RCON nicht erreichbar, wirkt nach Neustart". */
  note: z.string().max(200),
});

export const gameSettingsUpdateResponseSchema = z.strictObject({
  results: z.array(gameSettingResultSchema).max(20),
  view: gameSettingsResponseSchema,
});
export type GameSettingsUpdateResponse = z.infer<typeof gameSettingsUpdateResponseSchema>;

// ---- suggestions (stage 1) --------------------------------------------------------------

export const suggestionSeveritySchema = z.enum(['info', 'warn', 'crit']);

/**
 * What "Anwenden" calls. Each kind points to an existing route with its own
 * schema and confirmation (same names as SUGGESTION_ACTIONS of the AI slice).
 */
export const gameSuggestionActionSchema = z.discriminatedUnion('kind', [
  /** PUT /api/games/:id { values: { MEMORY } } (recreates a running game). */
  z.strictObject({
    kind: z.literal('game.setRam'),
    gameId: z.string().max(64),
    memory: z.string().regex(/^\d{1,3}G$/),
  }),
  /** PUT /api/games/:id { autoStopMinutes }. */
  z.strictObject({
    kind: z.literal('game.setSleep'),
    gameId: z.string().max(64),
    autoStopMinutes: z.number().int().min(0).max(1440),
  }),
  /** POST /api/games/:id/mods { projectId }. */
  z.strictObject({
    kind: z.literal('game.installMod'),
    gameId: z.string().max(64),
    /** Modrinth project id or slug. */
    projectId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$/),
    title: z.string().max(80),
  }),
  /** PUT /api/games/:id/settings { values: { [key]: value } }. */
  z.strictObject({
    kind: z.literal('game.setSetting'),
    gameId: z.string().max(64),
    key: settingKeySchema,
    value: settingValueSchema,
  }),
  /** POST /api/games/:id/migrate (step-up, confirmation in the dialog). */
  z.strictObject({
    kind: z.literal('game.move'),
    gameId: z.string().max(64),
    serverId: z.string().max(64),
  }),
]);
export type GameSuggestionAction = z.infer<typeof gameSuggestionActionSchema>;

export const gameSuggestionSchema = z.strictObject({
  /** Stable per cause, e.g. `game.ram.down:<gameId>`. */
  id: z.string().max(120),
  area: z.literal('game'),
  severity: suggestionSeveritySchema,
  /** German, e.g. "6 GB reichen, 10 GB belegt". */
  title: z.string().max(120),
  why: z.string().max(600),
  /** Facts with numbers, e.g. "Spitze 7 Tage: 4 Spieler". */
  evidence: z.array(z.string().max(200)).max(10),
  action: gameSuggestionActionSchema.optional(),
});
export type GameSuggestion = z.infer<typeof gameSuggestionSchema>;

/** Rules that could not run, with the German reason ("Zu wenig Statistik (2 von 7 Tagen)"). */
export const gameSuggestionSkippedSchema = z.strictObject({
  rule: z.enum(['ram', 'sleep', 'schedule', 'version', 'mods', 'host']),
  reason: z.string().max(200),
});

// GET /api/games/:id/suggestions
export const gameSuggestionsResponseSchema = z.strictObject({
  suggestions: z.array(gameSuggestionSchema).max(30),
  skipped: z.array(gameSuggestionSkippedSchema).max(10),
});
export type GameSuggestionsResponse = z.infer<typeof gameSuggestionsResponseSchema>;

/**
 * Consistency of a template's settings[] (the loader skips a template with
 * problems, the template test fails): unique keys, text never live, game rules
 * only live, RCON only when the template has RCON, field targets exist with a
 * matching type.
 */
export function templateSettingsProblems(t: {
  rcon: { supported: boolean };
  fields: readonly { key: string; type: string; options?: readonly string[] }[];
  settings?: readonly GameSetting[] | undefined;
}): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  const targets = new Set<string>();
  for (const s of t.settings ?? []) {
    if (seen.has(s.key)) problems.push(`${s.key}: duplicate key`);
    seen.add(s.key);
    const tk = JSON.stringify(s.target);
    if (targets.has(tk)) problems.push(`${s.key}: duplicate target`);
    targets.add(tk);
    if (s.live !== 'restart') {
      if (!t.rcon.supported) problems.push(`${s.key}: live needs RCON`);
      if (s.type === 'text') problems.push(`${s.key}: text is never sent over RCON`);
      if (s.live.values) {
        for (const k of Object.keys(s.live.values)) {
          const ok =
            s.type === 'boolean'
              ? k === 'true' || k === 'false'
              : s.type === 'select'
                ? s.options.includes(k)
                : false;
          if (!ok) problems.push(`${s.key}: live value ${k} is not a value of the setting`);
        }
      }
    }
    if (s.type === 'number' && (s.min > s.max || s.default < s.min || s.default > s.max)) {
      problems.push(`${s.key}: range`);
    }
    if (s.type === 'select') {
      if (!s.options.includes(s.default)) problems.push(`${s.key}: default not an option`);
      if (s.optionLabels && s.optionLabels.length !== s.options.length) {
        problems.push(`${s.key}: optionLabels length`);
      }
    }
    if (s.type === 'text' && [...s.default].length > s.maxLength) {
      problems.push(`${s.key}: default too long`);
    }
    switch (s.target.kind) {
      case 'gamerule':
        if (s.live === 'restart') problems.push(`${s.key}: game rules change only live`);
        else if (s.live.rcon !== `gamerule ${s.target.rule} {value}`) {
          problems.push(`${s.key}: game rule command must be "gamerule <rule> {value}"`);
        }
        if (s.type === 'text') problems.push(`${s.key}: game rules are boolean or number`);
        break;
      case 'field': {
        const key = s.target.field;
        const f = t.fields.find((x) => x.key === key);
        if (!f) problems.push(`${s.key}: field ${key} missing`);
        else if (f.type !== s.type) problems.push(`${s.key}: field ${key} has type ${f.type}`);
        else if (s.type === 'select') {
          const opts = f.options ?? [];
          if (s.options.some((o) => !opts.includes(o))) {
            problems.push(`${s.key}: options differ from field ${key}`);
          }
        }
        if (/PASS|PW$|_PW_|SECRET|TOKEN/.test(key)) problems.push(`${s.key}: secret field`);
        break;
      }
      case 'properties':
        break;
    }
  }
  return problems;
}

/** First Minecraft version with snake_case game rules (`keep_inventory`). */
export const MODERN_GAMERULES_FROM = '1.21.11';

/** `a` >= `b` for dotted versions (`26.1` > `1.21.11`). */
export function versionAtLeast(a: string, b: string): boolean {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x !== y) return x > y;
  }
  return true;
}

/**
 * Game rule name for a Minecraft version: legacy camelCase before 1.21.11,
 * snake_case from then on. Unknown version (LATEST, not reported yet) counts as
 * new. Null: the rule does not exist in that version.
 */
export function gameruleName(
  target: { rule: string; modernRule: string | null },
  mcVersion: string | null,
): string | null {
  const modern = mcVersion === null || versionAtLeast(mcVersion, MODERN_GAMERULES_FROM);
  return modern ? target.modernRule : target.rule;
}
