import { z } from 'zod';

/**
 * M27 Gameserver Plus (docs/M27-M28-PLAN.md "M27"): catalog with profiles,
 * modpacks from Modrinth (.mrpack) and CurseForge, worlds, a restricted console
 * for friends (share right `console`) and auto scaling to Azure.
 */

const idSchema = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
const serverIdSchema = z.string().min(1).max(64);
const ramGbSchema = z.number().int().min(1).max(256);

// ---- 1. catalog ----------------------------------------------------------------------

export const catalogPlacementSchema = z.strictObject({
  kind: z.enum(['server', 'azure']),
  /** Null for "Neuer Azure-Server". */
  serverId: serverIdSchema.nullable(),
  name: z.string().max(80),
  /** Connected, architecture fits and enough RAM free for the recommended size. */
  fits: z.boolean(),
  freeRamBytes: z.number().nonnegative().nullable(),
  /** German, e.g. "Läuft nicht auf arm64", "nur 2,1 GB frei"; null when it fits. */
  reason: z.string().max(120).nullable(),
});
export type CatalogPlacement = z.infer<typeof catalogPlacementSchema>;

export const catalogPresetSchema = z.strictObject({
  id: z.string().max(40),
  name: z.string().max(40),
  description: z.string().max(200),
  /** RAM of the profile (MEMORY), null when the template has no RAM field. */
  ramGb: ramGbSchema.nullable(),
  /** Template field values the order form starts with. */
  values: z.record(z.string(), z.union([z.string().max(200), z.number(), z.boolean()])),
  autoStopMinutes: z.number().int().min(0).max(1440).nullable(),
  /** "Backup täglich 04:00", null without a plan. */
  backupText: z.string().max(80).nullable(),
});

// POST /api/games/:id/preset { presetId } -> { ok }: backup plan now, settings after the first start.
export const gamePresetApplySchema = z.strictObject({
  presetId: z.string().regex(/^[a-z0-9][a-z0-9-]{1,30}$/),
});

const WEEKDAY_SHORT = ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'] as const;
/** "täglich 04:00", "Mo, Do 04:00". */
export function backupPlanText(b: { days: readonly number[]; time: string }): string {
  const days = [...new Set(b.days)].sort((x, y) => x - y);
  const when =
    days.length === 7 ? 'täglich' : days.map((d) => WEEKDAY_SHORT[d - 1] ?? '').join(', ');
  return `Backup ${when} ${b.time}`;
}

export const catalogEntrySchema = z.strictObject({
  id: z.string().max(40),
  name: z.string().max(80),
  summary: z.string().max(160),
  /** Typical player count (template catalog.players, else MAX_PLAYERS default). */
  players: z.number().int().min(1).max(200),
  ramMinGb: ramGbSchema,
  ramRecommendedGb: ramGbSchema,
  arch: z.array(z.enum(['amd64', 'arm64'])),
  mods: z.boolean(),
  worlds: z.boolean(),
  presets: z.array(catalogPresetSchema).max(8),
  /** Best first: fitting servers by free RAM, then "Neuer Azure-Server" when offered. */
  placements: z.array(catalogPlacementSchema).max(50),
  /** "Heimserver", "Pi", "Azure": names of servers it fits on (arch), Azure when offered. */
  runsOn: z.array(z.string().max(80)).max(50),
});
export type CatalogEntry = z.infer<typeof catalogEntrySchema>;

// GET /api/games/catalog
export const catalogResponseSchema = z.strictObject({
  entries: z.array(catalogEntrySchema),
  /** The cloud module is on and the Azure account is filled in. */
  azure: z.boolean(),
});
export type CatalogResponse = z.infer<typeof catalogResponseSchema>;

// POST /api/games/catalog/ram -> RAM suggestion by fixed rules; AI only on request.
export const ramAdviceRequestSchema = z.strictObject({
  templateId: z.string().max(40),
  players: z.number().int().min(1).max(200),
  /** Number of mods planned (0 for vanilla). */
  mods: z.number().int().min(0).max(500).default(0),
  /** Ask the AI as well (module ai on, key set). Never needed. */
  useAi: z.boolean().default(false),
});
export const ramAdviceResponseSchema = z.strictObject({
  ramGb: ramGbSchema,
  /** The RAM choices of the template (MEMORY options), the suggestion is one of them. */
  options: z.array(z.string().regex(/^\d{1,3}G$/)).max(50),
  /** German explanation of the rule (or of the AI answer). */
  text: z.string().max(300),
  usedAi: z.boolean(),
  /** The optional "KI fragen" button can be offered. */
  aiAvailable: z.boolean(),
});
export type RamAdviceResponse = z.infer<typeof ramAdviceResponseSchema>;

/** Extra RAM per mod in MB (same rule of thumb as the M24 Modpack-Assistent). */
export const RAM_PER_MOD_MB = 48;
/** Extra GB per 10 players above the template's typical count. */
export const RAM_PER_10_PLAYERS_GB = 1;

/**
 * Fixed rule (no AI): recommended RAM, plus 1 GB per 10 players above the
 * typical count, plus 48 MB per mod (rounded up to whole GB). Then the smallest
 * template option that is at least that much, else the largest option.
 */
export function ruleRamGb(input: {
  recommendedGb: number;
  typicalPlayers: number;
  players: number;
  mods: number;
  options: readonly string[];
}): { ramGb: number; text: string } {
  const extraPlayers = Math.max(0, input.players - input.typicalPlayers);
  const playerGb = Math.ceil(extraPlayers / 10) * RAM_PER_10_PLAYERS_GB;
  const modGb = Math.ceil((input.mods * RAM_PER_MOD_MB) / 1024);
  const want = input.recommendedGb + playerGb + modGb;
  const opts = input.options
    .map((o) => Number(o.slice(0, -1)))
    .filter((n) => Number.isInteger(n) && n > 0)
    .sort((a, b) => a - b);
  const ramGb = opts.length === 0 ? want : (opts.find((o) => o >= want) ?? opts.at(-1) ?? want);
  const parts = [`Empfohlen ${input.recommendedGb} GB`];
  if (playerGb > 0) parts.push(`+${playerGb} GB für ${input.players} Spieler`);
  if (modGb > 0) parts.push(`+${modGb} GB für ${input.mods} Mods`);
  let text = `${parts.join(', ')}: ${ramGb} GB.`;
  if (ramGb < want) text += ` Mehr bietet die Vorlage nicht (gewünscht ${want} GB).`;
  return { ramGb, text };
}

// ---- 2. modpacks ---------------------------------------------------------------------

/** Hosts the core and agent talk to for modpacks. Nothing else, no redirects elsewhere. */
export const MODPACK_HOSTS = {
  modrinthApi: 'api.modrinth.com',
  modrinthCdn: 'cdn.modrinth.com',
  curseforgeApi: 'api.curseforge.com',
  curseforgeCdn: ['edge.forgecdn.net', 'mediafilez.forgecdn.net'],
} as const;

/** Upload limit of a pack file (.mrpack / CurseForge zip). */
export const PACK_MAX_BYTES = 32 * 1024 * 1024;
/** Entries in the archive (central directory). */
export const PACK_MAX_ENTRIES = 5000;
/** Sum of uncompressed sizes of all entries (zip bomb). */
export const PACK_MAX_UNCOMPRESSED = 256 * 1024 * 1024;
/** Highest compression ratio of one entry (zip bomb). */
export const PACK_MAX_RATIO = 200;
/** modrinth.index.json / manifest.json. */
export const PACK_INDEX_MAX_BYTES = 4 * 1024 * 1024;
/** Mods in one pack. */
export const PACK_MAX_MODS = 500;

/**
 * File types allowed in overrides of a pack (configs, data, resources). No
 * executables or scripts (.sh, .bat, .exe, .py, .js …) and no hidden files.
 */
export const PACK_OVERRIDE_EXTENSIONS = [
  'json',
  'json5',
  'toml',
  'cfg',
  'conf',
  'properties',
  'txt',
  'yml',
  'yaml',
  'snbt',
  'nbt',
  'dat',
  'mcmeta',
  'png',
  'ogg',
  'lang',
  'zs',
  'md',
  'csv',
  'mca',
  'jar',
  'zip',
] as const;
/** Top folders an override may write into (below the server's data folder). */
export const PACK_OVERRIDE_ROOTS = [
  'config',
  'defaultconfigs',
  'mods',
  'kubejs',
  'scripts',
  'datapacks',
  'resourcepacks',
  'global_packs',
] as const;

export const packLoaderSchema = z.enum(['fabric', 'forge', 'neoforge', 'quilt']);
export type PackLoader = z.infer<typeof packLoaderSchema>;
/** Server type value (template field TYPE) per pack loader. Quilt runs Fabric mods. */
export const PACK_LOADER_TYPE: Record<PackLoader, string> = {
  fabric: 'FABRIC',
  quilt: 'FABRIC',
  forge: 'FORGE',
  neoforge: 'NEOFORGE',
};

/**
 * A link or code: modrinth.com/modpack/<slug>[/version/<id>], a Modrinth slug or
 * id, curseforge.com/minecraft/modpacks/<slug>, or a CurseForge project id.
 */
export const modpackLinkRequestSchema = z.strictObject({
  ref: z
    .string()
    .trim()
    .min(2)
    .max(300)
    .refine((t) => !/[\p{Cc}\p{Cf}\s]/u.test(t), { message: 'Ungültiger Link' }),
});

export const packModSchema = z.strictObject({
  fileName: z.string().max(120),
  sizeBytes: z.number().int().nonnegative(),
  origin: z.enum(['modrinth', 'curseforge']),
});
export const packSkippedSchema = z.strictObject({
  name: z.string().max(200),
  /** German: "nur für Clients", "Download beim Autor gesperrt", "Host nicht erlaubt". */
  reason: z.string().max(200),
});

// POST /api/games/:id/modpack/import (raw upload, ?name=<file>) or /import/link -> preview
export const modpackPreviewSchema = z.strictObject({
  planId: idSchema,
  source: z.enum(['modrinth', 'curseforge']),
  name: z.string().max(120),
  version: z.string().max(60),
  gameVersion: z.string().max(20),
  loader: packLoaderSchema,
  loaderVersion: z.string().max(40).nullable(),
  mods: z.array(packModSchema).max(PACK_MAX_MODS),
  skipped: z.array(packSkippedSchema).max(PACK_MAX_MODS),
  /**
   * Override files found. `configFiles` of them (config/ and defaultconfigs/,
   * text config types) are written on install; the rest is not applied.
   */
  overrides: z.strictObject({
    files: z.number().int().nonnegative(),
    bytes: z.number(),
    configFiles: z.number().int().nonnegative(),
  }),
  /** Compared with the pack installed before (empty on the first install). */
  diff: z.strictObject({
    added: z.array(z.string().max(120)).max(PACK_MAX_MODS),
    removed: z.array(z.string().max(120)).max(PACK_MAX_MODS),
    updated: z.array(z.string().max(120)).max(PACK_MAX_MODS),
  }),
  totalBytes: z.number().int().nonnegative(),
  ramGb: ramGbSchema.nullable(),
  ramText: z.string().max(300),
  /** Link friends get for the client pack (Modrinth project page), else null. */
  clientLink: z.string().max(300).nullable(),
});
export type ModpackPreview = z.infer<typeof modpackPreviewSchema>;

// POST /api/games/:id/modpack/import/install (step-up) -> 202 status
export const modpackImportInstallSchema = z.strictObject({
  planId: idSchema,
  confirm: z.literal(true),
});

export const modpackJobStateSchema = z.enum(['idle', 'running', 'ok', 'rolled_back', 'failed']);
// GET /api/games/:id/modpack/import/status
export const modpackJobSchema = z.strictObject({
  state: modpackJobStateSchema,
  /** German step text ("Backup …", "Mods laden 12/40", "Server startet …"). */
  step: z.string().max(200).nullable(),
  pack: z.strictObject({ name: z.string().max(120), version: z.string().max(60) }).nullable(),
  finishedAt: z.iso.datetime().nullable(),
});
export type ModpackJob = z.infer<typeof modpackJobSchema>;

/** CurseForge API keys: printable ASCII, 20–100 chars. */
export const curseforgeKeySchema = z.string().regex(/^[\x21-\x7e]{20,100}$/);
// GET /api/games/curseforge -> { keySet }; PUT { key } and DELETE need step-up.
export const curseforgeSettingsSchema = z.strictObject({ keySet: z.boolean() });
export const curseforgeKeyRequestSchema = z.strictObject({ key: curseforgeKeySchema });

// Share API GET /modpack (any active link): the client pack for friends.
export const shareModpackResponseSchema = z.strictObject({
  pack: z
    .strictObject({
      name: z.string().max(120),
      version: z.string().max(60),
      gameVersion: z.string().max(20),
      loader: packLoaderSchema,
      /** https://modrinth.com/modpack/<slug> or null (CurseForge: name and version only). */
      link: z.string().max(300).nullable(),
    })
    .nullable(),
});
export type ShareModpackResponse = z.infer<typeof shareModpackResponseSchema>;

// ---- 3. worlds -----------------------------------------------------------------------

/** Folder name below worlds/. `world` is the template's first world. */
export const worldNameSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/, {
  message: 'Nur Kleinbuchstaben, Ziffern und Bindestrich (1–32 Zeichen).',
});
export const worldTypeSchema = z.enum(['normal', 'flat', 'large_biomes', 'amplified']);
export type WorldType = z.infer<typeof worldTypeSchema>;
/** itzg LEVEL_TYPE values. */
export const WORLD_TYPE_VALUE: Record<WorldType, string> = {
  normal: 'minecraft:normal',
  flat: 'minecraft:flat',
  large_biomes: 'minecraft:large_biomes',
  amplified: 'minecraft:amplified',
};
export const WORLD_TYPE_LABEL: Record<WorldType, string> = {
  normal: 'Normal',
  flat: 'Flach',
  large_biomes: 'Große Biome',
  amplified: 'Zerklüftet',
};
export const worldLabelSchema = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .regex(/^[\p{L}\p{N} ._'-]+$/u, { message: "Nur Buchstaben, Ziffern, Leerzeichen und . _ ' -" });
export const worldSeedSchema = z
  .string()
  .trim()
  .max(40)
  .regex(/^-?[A-Za-z0-9]*$/, { message: 'Seed: Ziffern oder Buchstaben' });

/** Folder of a world below dataDir: `world` or `worlds/<name>`. */
export function worldFolder(name: string): string {
  return name === 'world' ? 'world' : `worlds/${name}`;
}

export const worldSchema = z.strictObject({
  name: worldNameSchema,
  label: z.string().max(40),
  active: z.boolean(),
  seed: z.string().max(40),
  type: worldTypeSchema,
  createdAt: z.iso.datetime(),
  /** Played at least once (a folder exists on the server). */
  generated: z.boolean(),
});
export type World = z.infer<typeof worldSchema>;

export const worldParamsSchema = z.strictObject({ id: idSchema, world: worldNameSchema });

// GET /api/games/:id/worlds
export const worldListResponseSchema = z.strictObject({
  supported: z.boolean(),
  worlds: z.array(worldSchema).max(20),
  job: z
    .strictObject({
      state: z.enum(['running', 'ok', 'failed']),
      step: z.string().max(200),
    })
    .nullable(),
});
export type WorldListResponse = z.infer<typeof worldListResponseSchema>;
export const WORLDS_MAX = 20;

// POST /api/games/:id/worlds -> list
export const worldCreateRequestSchema = z.strictObject({
  name: worldNameSchema.refine((n) => n !== 'world', { message: 'Name ist vergeben.' }),
  label: worldLabelSchema,
  seed: worldSeedSchema.default(''),
  type: worldTypeSchema.default('normal'),
});
// PATCH /api/games/:id/worlds/:world { label } -> list (only the shown name)
export const worldRenameRequestSchema = z.strictObject({ label: worldLabelSchema });
// DELETE /api/games/:id/worlds/:world { confirmName } (step-up, not the active world)
export const worldDeleteRequestSchema = z.strictObject({ confirmName: worldNameSchema });
// POST /api/games/:id/worlds/:world/activate -> 202 list (stop, backup, switch, start)

// ---- 4. restricted console for friends (share right `console`) ----------------------

export const consoleArgSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('player') }),
  z.strictObject({ kind: z.literal('number'), min: z.number().int(), max: z.number().int() }),
  z.strictObject({
    kind: z.literal('choice'),
    options: z
      .array(z.string().regex(/^[a-z_]{1,20}$/))
      .min(1)
      .max(10),
  }),
]);
export type ConsoleArg = z.infer<typeof consoleArgSchema>;

export interface ConsoleBlock {
  id: string;
  label: string;
  description: string;
  /** Literal words and arguments, in order. The command is rebuilt from these. */
  tokens: readonly (string | ConsoleArg)[];
}

const MC_PLAYER = /^[A-Za-z0-9_]{3,16}$/;

/** Building blocks per template the admin can give a friend (nothing else reaches RCON). */
export const FRIEND_CONSOLE_BLOCKS: Readonly<Record<string, readonly ConsoleBlock[]>> = {
  'minecraft-java': [
    {
      id: 'time',
      label: 'Zeit',
      description: 'Tageszeit setzen (Tag, Mittag, Nacht, Mitternacht).',
      tokens: ['time', 'set', { kind: 'choice', options: ['day', 'noon', 'night', 'midnight'] }],
    },
    {
      id: 'weather',
      label: 'Wetter',
      description: 'Wetter ändern (klar, Regen, Gewitter).',
      tokens: ['weather', { kind: 'choice', options: ['clear', 'rain', 'thunder'] }],
    },
    {
      id: 'tp',
      label: 'Spieler teleportieren',
      description: 'Einen Spieler zu einem anderen teleportieren.',
      tokens: ['tp', { kind: 'player' }, { kind: 'player' }],
    },
    {
      id: 'list',
      label: 'Spielerliste',
      description: 'Zeigt, wer online ist.',
      tokens: ['list'],
    },
  ],
};
/** Blocks a new `console` link gets until the admin picks others. */
export const FRIEND_CONSOLE_DEFAULT = ['time', 'weather', 'list'] as const;
/** Commands per friend and minute. */
export const FRIEND_CONSOLE_PER_MINUTE = 6;
export const FRIEND_CONSOLE_MAX_CHARS = 100;

/** "time set <day|noon|night|midnight>" */
export function consoleUsage(b: ConsoleBlock): string {
  return b.tokens
    .map((t) =>
      typeof t === 'string'
        ? t
        : t.kind === 'player'
          ? '<Spieler>'
          : t.kind === 'number'
            ? `<${t.min}–${t.max}>`
            : `<${t.options.join('|')}>`,
    )
    .join(' ');
}

/**
 * Matches a friend's line against the allowed blocks. Refuses control and
 * format characters, `;`, `\`, `&`, `|`, `$`, `` ` ``, quotes and anything
 * longer than 100 chars. The returned command is rebuilt from the block's
 * literal words and the checked arguments, never the friend's text.
 */
export function parseFriendCommand(
  line: string,
  blocks: readonly ConsoleBlock[],
): { ok: true; block: ConsoleBlock; command: string } | { ok: false } {
  if (typeof line !== 'string' || line.length > FRIEND_CONSOLE_MAX_CHARS) return { ok: false };
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp};\\&|$`"'<>]/u.test(line)) return { ok: false };
  const trimmed = line.trim().replace(/^\//, '');
  if (trimmed === '' || /\s{2,}/.test(trimmed) || /[^\x20-\x7e]/.test(trimmed)) {
    return { ok: false };
  }
  const words = trimmed.split(' ');
  for (const block of blocks) {
    if (block.tokens.length !== words.length) continue;
    const out: string[] = [];
    let ok = true;
    block.tokens.forEach((t, i) => {
      const w = words[i] ?? '';
      if (!ok) return;
      if (typeof t === 'string') {
        if (w.toLowerCase() !== t) ok = false;
        else out.push(t);
      } else if (t.kind === 'player') {
        if (!MC_PLAYER.test(w)) ok = false;
        else out.push(w);
      } else if (t.kind === 'number') {
        if (!/^-?\d{1,6}$/.test(w) || Number(w) < t.min || Number(w) > t.max) ok = false;
        else out.push(String(Number(w)));
      } else {
        const v = w.toLowerCase();
        const hit = t.options.find((o) => o === v);
        if (hit === undefined) ok = false;
        else out.push(hit);
      }
    });
    if (ok) return { ok: true, block, command: out.join(' ') };
  }
  return { ok: false };
}

export const consoleBlockViewSchema = z.strictObject({
  id: z.string().max(20),
  label: z.string().max(40),
  description: z.string().max(200),
  usage: z.string().max(120),
});
// Share API GET /console/blocks -> the link's blocks (right `console`)
export const shareConsoleBlocksResponseSchema = z.strictObject({
  blocks: z.array(consoleBlockViewSchema).max(20),
});
export type ShareConsoleBlocksResponse = z.infer<typeof shareConsoleBlocksResponseSchema>;

const blockIdSchema = z.string().regex(/^[a-z][a-z0-9_]{0,19}$/);
// GET /api/shares/:id/console -> { blocks, available }; PUT { blocks } (step-up)
export const shareConsoleConfigRequestSchema = z.strictObject({
  blocks: z
    .array(blockIdSchema)
    .max(20)
    .refine((b) => new Set(b).size === b.length, { message: 'duplicate' }),
});
export const shareConsoleConfigResponseSchema = z.strictObject({
  blocks: z.array(blockIdSchema),
  available: z.array(consoleBlockViewSchema),
});
export type ShareConsoleConfigResponse = z.infer<typeof shareConsoleConfigResponseSchema>;

// ---- 5. auto scaling on Azure --------------------------------------------------------

const clockTime = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);

export const autoscaleRuleSchema = z
  .strictObject({
    enabled: z.boolean(),
    /** Move up from this many players (null: no player rule). */
    upPlayers: z.number().int().min(1).max(200).nullable(),
    /** Or when TPS stays below this value (null: no TPS rule). */
    upTpsBelow: z.number().min(1).max(20).nullable(),
    upMinutes: z.number().int().min(1).max(120).default(5),
    /** Move back below this many players. */
    downPlayersBelow: z.number().int().min(0).max(200),
    downMinutes: z.number().int().min(5).max(720).default(30),
    /** The bigger server (an Azure machine of the cloud module). */
    bigServerId: serverIdSchema,
    /** The normal server (home server or another machine). */
    smallServerId: serverIdSchema,
    /** empty: only when nobody is online; time: also at this time with announcement. */
    moveWhen: z.enum(['empty', 'time']).default('empty'),
    moveTime: clockTime.nullable().default(null),
    /** Announce over RCON (say) and Discord before moving. */
    announce: z.boolean().default(true),
  })
  .refine((r) => r.upPlayers !== null || r.upTpsBelow !== null, {
    message: 'Spieler- oder TPS-Regel fehlt.',
  })
  .refine((r) => r.bigServerId !== r.smallServerId, { message: 'Zwei verschiedene Server.' })
  .refine((r) => r.moveWhen === 'empty' || r.moveTime !== null, { message: 'Uhrzeit fehlt.' })
  .refine((r) => r.upPlayers === null || r.downPlayersBelow < r.upPlayers, {
    message: 'Zurück-Grenze muss unter der Umzugs-Grenze liegen.',
  });
export type AutoscaleRule = z.infer<typeof autoscaleRuleSchema>;

export const autoscaleBlockSchema = z.enum([
  'players_online',
  'over_budget',
  'no_prices',
  'not_cloud',
  'busy',
  /** The player count could not be read: never guess 0. */
  'players_unknown',
]);
export type AutoscaleBlock = z.infer<typeof autoscaleBlockSchema>;
export const AUTOSCALE_BLOCK_TEXT: Record<AutoscaleBlock, string> = {
  players_online: 'Wartet, bis niemand mehr spielt.',
  over_budget: 'Budget erreicht: kein Umzug.',
  no_prices: 'Keine bestätigte Preisliste: kein Umzug.',
  not_cloud: 'Der große Server ist keine Azure-Maschine.',
  busy: 'Gerade läuft eine andere Aktion.',
  players_unknown: 'Spielerzahl unbekannt: kein Umzug.',
};

export const autoscaleStateSchema = z.strictObject({
  /** Where the game runs now relative to the rule. */
  position: z.enum(['small', 'big', 'other']),
  pending: z.enum(['up', 'down']).nullable(),
  /** Since when the condition of `pending` holds. */
  since: z.iso.datetime().nullable(),
  blocked: autoscaleBlockSchema.nullable(),
  lastMoveAt: z.iso.datetime().nullable(),
  /** German result of the last move. */
  lastText: z.string().max(200).nullable(),
  /** Status with shape and text (UP/WARN/DOWN/OFF): off without an active rule, crit after a failed move. */
  status: z.enum(['ok', 'warn', 'crit', 'off']),
  /** German one-line summary of the state. */
  text: z.string().max(400),
});
export type AutoscaleState = z.infer<typeof autoscaleStateSchema>;

// GET /api/games/:id/autoscale; PUT { rule } (step-up) -> same; DELETE (rule off)
export const autoscaleResponseSchema = z.strictObject({
  rule: autoscaleRuleSchema.nullable(),
  state: autoscaleStateSchema,
  /** Azure machines usable as the big server. */
  machines: z.array(
    z.strictObject({ serverId: serverIdSchema, name: z.string(), size: z.string() }),
  ),
});
export type AutoscaleResponse = z.infer<typeof autoscaleResponseSchema>;
export const autoscaleRequestSchema = z.strictObject({ rule: autoscaleRuleSchema });

export interface AutoscaleSample {
  at: number;
  players: number | null;
  tps: number | null;
}

/** "HH:MM" of `ms` in the given time zone offset-free local clock (caller supplies). */
export type ClockOf = (ms: number) => string;

/**
 * The decision of one tick (pure). `pending` and `since` are kept by the caller.
 * A move only happens when nobody is online, or at the rule's time (moveWhen
 * time, announced before), never over budget and never without confirmed
 * prices for the big server.
 */
export function decideAutoscale(input: {
  rule: AutoscaleRule;
  position: 'small' | 'big' | 'other';
  sample: AutoscaleSample;
  pending: 'up' | 'down' | null;
  since: number | null;
  overBudget: boolean;
  pricesConfirmed: boolean;
  clock: string;
}): {
  pending: 'up' | 'down' | null;
  since: number | null;
  move: 'up' | 'down' | null;
  blocked: AutoscaleBlock | null;
} {
  const { rule, position, sample } = input;
  const none = { pending: null, since: null, move: null, blocked: null } as const;
  if (!rule.enabled || position === 'other') return none;
  // Unknown is never 0: no timer runs and nothing moves until the count is known again.
  if (sample.players === null) {
    return { pending: null, since: null, move: null, blocked: 'players_unknown' };
  }
  const players = sample.players;
  let want: 'up' | 'down' | null = null;
  if (position === 'small') {
    const byPlayers = rule.upPlayers !== null && players >= rule.upPlayers;
    const byTps = rule.upTpsBelow !== null && sample.tps !== null && sample.tps < rule.upTpsBelow;
    if (byPlayers || byTps) want = 'up';
  } else if (players < rule.downPlayersBelow || players === 0) {
    want = 'down';
  }
  // The condition must hold the whole time; a gap resets the timer. Once the
  // timer ran out the move is due and waits for an empty server (or the time).
  let pending = input.pending;
  let since = input.since;
  const due = (p: 'up' | 'down'): boolean =>
    since !== null &&
    sample.at - since >= (p === 'up' ? rule.upMinutes : rule.downMinutes) * 60_000;
  if (want !== null && pending !== want) {
    pending = want;
    since = sample.at;
  } else if (want === null && pending !== null && !due(pending)) {
    pending = null;
    since = null;
  }
  if (pending === null || !due(pending)) return { pending, since, move: null, blocked: null };
  const atTime = rule.moveWhen === 'time' && rule.moveTime === input.clock;
  if (players > 0 && !atTime) return { pending, since, move: null, blocked: 'players_online' };
  if (pending === 'up') {
    if (input.overBudget) return { pending, since, move: null, blocked: 'over_budget' };
    if (!input.pricesConfirmed) return { pending, since, move: null, blocked: 'no_prices' };
  }
  return { pending, since, move: pending, blocked: null };
}
