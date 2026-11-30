import { z } from 'zod';
import { modrinthIdSchema } from './game-features.js';

/**
 * M24 Modpack-Assistent (docs/M24-KI-PLAN.md): a wish as text or as categories.
 * Without AI: curated building blocks per loader and version. With AI: search
 * terms -> Modrinth search -> the AI only picks from the projects found. Then
 * hard checks in the core: a version for game version and loader, required
 * dependencies resolved, Modrinth `incompatible` excluded. Installation only
 * after confirmation, with a backup first.
 */

export const MODPACK_CATEGORIES = [
  'performance',
  'technik',
  'abenteuer',
  'bauen',
  'karte',
  'qol',
] as const;
export const modpackCategorySchema = z.enum(MODPACK_CATEGORIES);
export type ModpackCategory = z.infer<typeof modpackCategorySchema>;

export const MODPACK_CATEGORY_LABEL: Record<ModpackCategory, string> = {
  performance: 'Performance',
  technik: 'Technik',
  abenteuer: 'Abenteuer',
  bauen: 'Bauen',
  karte: 'Karte',
  qol: 'Komfort (QoL)',
};

/** Mods in one plan (with dependencies). */
export const MODPACK_MAX_MODS = 30;

// POST /api/games/:id/modpack/plan
export const modpackPlanRequestSchema = z
  .strictObject({
    categories: z
      .array(modpackCategorySchema)
      .max(MODPACK_CATEGORIES.length)
      .refine((c) => new Set(c).size === c.length, { message: 'duplicate' })
      .default([]),
    /** "Survival mit Technik und Performance". */
    text: z
      .string()
      .trim()
      .max(200)
      .refine((t) => !/[\p{Cc}\p{Cf}]/u.test(t), { message: 'Steuerzeichen sind nicht erlaubt.' })
      .default(''),
    /** Ask the AI (module on, key set); otherwise the curated blocks. */
    useAi: z.boolean().default(false),
  })
  .refine((v) => v.categories.length > 0 || v.text !== '', {
    message: 'Wunsch oder Kategorie fehlt.',
  });
export type ModpackPlanRequest = z.input<typeof modpackPlanRequestSchema>;

export const modpackModSchema = z.strictObject({
  projectId: modrinthIdSchema,
  slug: z.string().max(100),
  title: z.string().max(200),
  versionNumber: z.string().max(60),
  sizeBytes: z.number().int().nonnegative(),
  /** block = curated, ai = picked by the AI from the search, dependency = required by another. */
  reason: z.enum(['block', 'ai', 'dependency']),
  category: modpackCategorySchema.nullable(),
  /** Title of the mod that needs this one (reason dependency). */
  requiredBy: z.string().max(200).nullable(),
});
export type ModpackMod = z.infer<typeof modpackModSchema>;

export const modpackExcludedSchema = z.strictObject({
  title: z.string().max(200),
  /** German: "keine Version für Fabric 1.21", "unverträglich mit Sodium", "schon installiert". */
  reason: z.string().max(200),
});

export const modpackPlanResponseSchema = z.strictObject({
  loader: z.string().max(20),
  gameVersion: z.string().max(20),
  mods: z.array(modpackModSchema).max(MODPACK_MAX_MODS),
  excluded: z.array(modpackExcludedSchema).max(100),
  totalBytes: z.number().int().nonnegative(),
  /** Estimated extra RAM for the mods (MB). */
  extraRamMb: z.number().int().nonnegative(),
  /** German hint: "Mit 12 Mods eher 6 GB statt 4 GB.". */
  ramText: z.string().max(200),
  usedAi: z.boolean(),
});
export type ModpackPlanResponse = z.infer<typeof modpackPlanResponseSchema>;

// POST /api/games/:id/modpack/install { projectIds, confirm: true } -> ModpackInstallResponse
// Backup first (stops on a failed backup), then one install per project through
// the existing mod route.
export const modpackInstallRequestSchema = z.strictObject({
  projectIds: z
    .array(modrinthIdSchema)
    .min(1)
    .max(MODPACK_MAX_MODS)
    .refine((p) => new Set(p).size === p.length, { message: 'duplicate' }),
  confirm: z.literal(true),
});
export const modpackInstallResponseSchema = z.strictObject({
  backup: z.boolean(),
  results: z.array(
    z.strictObject({
      projectId: modrinthIdSchema,
      ok: z.boolean(),
      /** German error text (never agent output). */
      error: z.string().max(300).nullable(),
    }),
  ),
});
export type ModpackInstallResponse = z.infer<typeof modpackInstallResponseSchema>;
