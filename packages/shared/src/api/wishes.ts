import { z } from 'zod';
import { modrinthIdSchema, modrinthRefSchema } from './game-features.js';
import { configValueSchema, settingKeySchema } from './game-settings.js';

/**
 * M24 Wunschliste (docs/M24-KI-PLAN.md, WP Gewählte Zusatzpakete): friends with
 * the share right `wish` suggest a mod (Modrinth search through the core), a
 * setting from the template's settings[] or a new game from the templates, and
 * vote +1. The admin accepts (it becomes a normal suggestion with confirmation)
 * or rejects (with an optional sentence). Stored in `settings` (no migration).
 *
 * Free text is display only: never HTML, never part of a prompt unless marked as
 * foreign text (`foreignText` in the core).
 */

/** Longest free text of a wish. */
export const WISH_NOTE_MAX = 280;
/** Open wishes per game server. */
export const WISH_OPEN_MAX = 20;
/** New wishes per link and hour. */
export const WISH_PER_HOUR = 5;
/** Wishes kept per game (open and decided, newest first). */
export const WISH_KEEP_MAX = 60;

/** Control, format and bidi characters are refused (the text is shown as is). */
const NOTE_BAD = /[\p{Cc}\p{Cf}]/u;

export const wishNoteSchema = z
  .string()
  .trim()
  .max(WISH_NOTE_MAX)
  .refine((t) => !NOTE_BAD.test(t), { message: 'Steuerzeichen sind nicht erlaubt.' });

export const wishIdSchema = z.string().regex(/^[A-Za-z0-9_-]{12,32}$/);
export const wishKindSchema = z.enum(['mod', 'setting', 'game']);
export type WishKind = z.infer<typeof wishKindSchema>;
export const wishStateSchema = z.enum(['open', 'accepted', 'rejected', 'done']);
export type WishState = z.infer<typeof wishStateSchema>;

const templateIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{1,40}$/);
const settingValueSchema = z.union([configValueSchema, z.number().finite(), z.boolean()]);
/** Mod title from the Modrinth search, shown only (same rules as a note). */
const wishTitleSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .refine((t) => !NOTE_BAD.test(t), { message: 'Steuerzeichen sind nicht erlaubt.' });

/** What a friend wishes for. */
export const wishTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('mod'), projectId: modrinthRefSchema, title: wishTitleSchema }),
  z.strictObject({ kind: z.literal('setting'), key: settingKeySchema, value: settingValueSchema }),
  z.strictObject({ kind: z.literal('game'), templateId: templateIdSchema }),
]);
export type WishTarget = z.infer<typeof wishTargetSchema>;

// ---- friend side (/s/api/wishes*, gateway /api/share-gateway/wishes*) -------------

// POST /s/api/wishes { target, note } -> ShareWishesResponse (right `wish`)
export const shareWishCreateSchema = z.strictObject({
  target: wishTargetSchema,
  note: wishNoteSchema.default(''),
});
export type ShareWishCreate = z.input<typeof shareWishCreateSchema>;

// POST /s/api/wishes/vote { id } -> ShareWishesResponse (+1, once per link)
export const shareWishVoteSchema = z.strictObject({ id: wishIdSchema });

// GET /s/api/wishes/mods?q= -> Modrinth search for this game (loader + version)
export const shareWishModSearchQuerySchema = z.strictObject({
  q: z.string().trim().min(2).max(60),
});
export const shareWishModSearchResponseSchema = z.strictObject({
  hits: z
    .array(
      z.strictObject({
        projectId: modrinthIdSchema,
        title: z.string().max(100),
        description: z.string().max(200),
      }),
    )
    .max(10),
});

/** A wish as a friend sees it: no person names of other friends, no ids of the hub. */
export const shareWishSchema = z.strictObject({
  id: wishIdSchema,
  target: wishTargetSchema,
  /** German label: "Mod Lithium", "Schwierigkeit: hard", "Neues Spiel: Valheim". */
  label: z.string().max(160),
  note: z.string().max(WISH_NOTE_MAX),
  votes: z.number().int().min(0),
  /** Written by this link. */
  own: z.boolean(),
  /** This link voted +1. */
  voted: z.boolean(),
  state: wishStateSchema,
  /** The admin's sentence on a rejection (display only). */
  reply: z.string().max(WISH_NOTE_MAX).nullable(),
  createdAt: z.iso.datetime(),
});
export type ShareWish = z.infer<typeof shareWishSchema>;

/** Settings a friend may wish for (key, label, options), from the template's settings[]. */
export const shareWishOptionsSchema = z.strictObject({
  settings: z
    .array(
      z.strictObject({
        key: settingKeySchema,
        label: z.string().max(80),
        type: z.enum(['select', 'boolean', 'number', 'text']),
        options: z.array(z.strictObject({ value: z.string().max(40), label: z.string().max(80) })),
        min: z.number().nullable(),
        max: z.number().nullable(),
      }),
    )
    .max(60),
  templates: z.array(z.strictObject({ id: templateIdSchema, name: z.string().max(80) })).max(60),
  /** Mods can be searched (Minecraft with Fabric or Paper). */
  mods: z.boolean(),
});
export type ShareWishOptions = z.infer<typeof shareWishOptionsSchema>;

// GET /s/api/wishes -> { wishes, options, openMax }
export const shareWishesResponseSchema = z.strictObject({
  wishes: z.array(shareWishSchema).max(WISH_KEEP_MAX),
  options: shareWishOptionsSchema,
  openMax: z.number().int(),
});
export type ShareWishesResponse = z.infer<typeof shareWishesResponseSchema>;

// ---- admin side (/api/games/:id/wishes*, session) -------------------------------

export const wishSchema = shareWishSchema
  .omit({ own: true, voted: true })
  .extend({ person: z.string().max(40), shareId: z.string().max(64) });
export type Wish = z.infer<typeof wishSchema>;

// GET /api/games/:id/wishes
export const wishListResponseSchema = z.strictObject({ wishes: z.array(wishSchema) });
export type WishListResponse = z.infer<typeof wishListResponseSchema>;

export const wishParamsSchema = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  wishId: wishIdSchema,
});

// POST /api/games/:id/wishes/:wishId/accept {} -> { wish, suggestionId }
// The wish becomes a suggestion (game.installMod / game.setSetting, or a note
// without action for a new game); "Anwenden" asks as by hand.
export const wishAcceptResponseSchema = z.strictObject({
  wish: wishSchema,
  suggestionId: z.string().max(64),
});

// POST /api/games/:id/wishes/:wishId/reject { reply? } -> { wish }
export const wishRejectRequestSchema = z.strictObject({ reply: wishNoteSchema.default('') });
export const wishResponseSchema = z.strictObject({ wish: wishSchema });

// GET/PUT /api/settings/wishes { discord } : new wishes go to the game's Discord webhook.
export const wishSettingsSchema = z.strictObject({ discord: z.boolean() });
