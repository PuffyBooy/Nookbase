import { z } from 'zod';
import { containerRefSchema, homelabPathSchema } from '../agent-protocol.js';
import { appIdSchema } from '../agent-automation.js';
import {
  appBindSchema,
  appParamKeySchema,
  appTemplateCustomRequestSchema,
  appTemplateIdSchema,
} from './apps.js';
import { modrinthIdSchema } from './game-features.js';
import { gameNameSchema } from './games.js';
import { selfhealModeSchema } from './selfheal.js';
import { serverIdSchema } from './servers.js';
import { taskNameSchema, taskScheduleSchema } from './tasks.js';
import { prioritySchema } from './throttle.js';

/**
 * M24 Server-Rezept (docs/M24-KI-PLAN.md): everything the hub set up on one
 * server as a YAML file with a version number. Secrets never go into it: app
 * passwords and secret game fields are left out and generated again on import,
 * tokens are asked again (the app shows "Token fehlt"). Worlds and data come
 * through backups, never through the recipe.
 *
 * Import: the file is parsed and checked against this schema only (strict, every
 * value checked again by the route that creates it), then a preview (what is
 * created, RAM, ports, architecture), then step by step through the existing
 * routes: compose of own app templates goes through the M21 check of
 * POST /api/apps/templates, no path outside /opt/homelab.
 */

export const RECIPE_VERSION = 1;
export const RECIPE_KIND = 'homelab-zentrale/server-rezept';
/** Largest recipe file. */
export const RECIPE_MAX_BYTES = 512 * 1024;

const plainValueSchema = z.union([
  z
    .string()
    .max(200)
    .refine((v) => !/[\0$\r\n]/.test(v), { message: 'invalid characters' }),
  z.number().finite(),
  z.boolean(),
]);
const envKeySchema = z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/);
const gameTemplateIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{1,40}$/);
const imageSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_./:@-]{0,255}$/);

export const recipeAppSchema = z.strictObject({
  templateId: appTemplateIdSchema,
  appId: appIdSchema,
  name: z.string().trim().min(1).max(60),
  bind: appBindSchema,
  /** Plain values only; passwords are never exported. */
  params: z.record(appParamKeySchema, plainValueSchema),
});

export const recipeGameSchema = z.strictObject({
  templateId: gameTemplateIdSchema,
  name: gameNameSchema,
  /** Field values without secret fields. */
  values: z.record(envKeySchema, plainValueSchema),
  autoStopMinutes: z.number().int().min(0).max(1440),
  wakeOnConnect: z.boolean(),
  mods: z
    .array(z.strictObject({ projectId: modrinthIdSchema, title: z.string().max(200) }))
    .max(100),
  priority: z
    .strictObject({
      priority: prioritySchema,
      allowStop: z.boolean(),
      allowStopWithPlayers: z.boolean(),
    })
    .nullable(),
});

/** Tasks without command tasks (a command may hold a secret). */
export const recipeTaskActionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('container.restart'), container: containerRefSchema }),
  z.strictObject({ kind: z.literal('container.start'), container: containerRefSchema }),
  z.strictObject({ kind: z.literal('container.stop'), container: containerRefSchema }),
  z.strictObject({ kind: z.literal('compose.update'), dir: homelabPathSchema }),
  z.strictObject({ kind: z.literal('system.cleanup') }),
]);

export const recipeTaskSchema = z.strictObject({
  name: taskNameSchema,
  action: recipeTaskActionSchema,
  schedule: taskScheduleSchema,
  enabled: z.boolean(),
  notifyOnFailure: z.boolean(),
});

export const recipeSchema = z.strictObject({
  kind: z.literal(RECIPE_KIND),
  version: z.literal(RECIPE_VERSION),
  exportedAt: z.iso.datetime(),
  source: z.strictObject({
    name: z.string().max(64),
    arch: z.string().max(20).nullable(),
    ramBytes: z.number().int().nonnegative().nullable(),
  }),
  /** Own App-Store templates the apps use (compose goes through the M21 check on import). */
  templates: z.array(appTemplateCustomRequestSchema).max(20),
  apps: z.array(recipeAppSchema).max(50),
  games: z.array(recipeGameSchema).max(20),
  tasks: z.array(recipeTaskSchema).max(50),
  selfheal: z
    .array(z.strictObject({ container: containerRefSchema, mode: selfhealModeSchema }))
    .max(100),
  priorities: z
    .array(
      z.strictObject({
        container: containerRefSchema,
        priority: prioritySchema,
        allowStop: z.boolean(),
      }),
    )
    .max(100),
  /** Info only (compose files may hold secrets): stacks are moved with backups. */
  stacks: z
    .array(
      z.strictObject({
        project: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/),
        images: z.array(imageSchema).max(30),
      }),
    )
    .max(50),
});
export type Recipe = z.infer<typeof recipeSchema>;

// GET /api/servers/:id/recipe -> { yaml, fileName }
export const recipeExportResponseSchema = z.strictObject({
  yaml: z.string().max(RECIPE_MAX_BYTES),
  fileName: z.string().regex(/^[a-z0-9-]{1,80}\.rezept\.yaml$/),
  counts: z.strictObject({
    apps: z.number().int(),
    games: z.number().int(),
    tasks: z.number().int(),
    selfheal: z.number().int(),
    priorities: z.number().int(),
    stacks: z.number().int(),
  }),
});
export type RecipeExportResponse = z.infer<typeof recipeExportResponseSchema>;

const recipeYamlSchema = z.string().min(1).max(RECIPE_MAX_BYTES);

// POST /api/recipes/preview { serverId, yaml } -> RecipePreview
export const recipePreviewRequestSchema = z.strictObject({
  serverId: serverIdSchema,
  yaml: recipeYamlSchema,
});

export const recipeStepKindSchema = z.enum([
  'template',
  'app',
  'game',
  'mods',
  'priority',
  'selfheal',
  'task',
]);

export const recipeStepSchema = z.strictObject({
  index: z.number().int().nonnegative(),
  kind: recipeStepKindSchema,
  /** German: "App Jellyfin anlegen". */
  title: z.string().max(200),
  ramMb: z.number().int().nonnegative().nullable(),
  ports: z.array(z.number().int()).max(20),
  /** German notes: "Passwort wird neu erzeugt", "Token danach eintragen". */
  notes: z.array(z.string().max(200)).max(10),
  /** German problems that will make this step fail (port taken, template missing). */
  problems: z.array(z.string().max(300)).max(10),
});
export type RecipeStep = z.infer<typeof recipeStepSchema>;

export const recipePreviewSchema = z.strictObject({
  sourceName: z.string().max(64),
  exportedAt: z.iso.datetime(),
  steps: z.array(recipeStepSchema).max(500),
  arch: z.strictObject({
    source: z.string().max(20).nullable(),
    target: z.string().max(20).nullable(),
    ok: z.boolean(),
  }),
  ramNeedMb: z.number().int().nonnegative(),
  ramFreeMb: z.number().int().nullable(),
  /** Info only: stacks are not created by a recipe. */
  stacks: z.array(z.string().max(64)).max(50),
});
export type RecipePreview = z.infer<typeof recipePreviewSchema>;

// POST /api/recipes/apply { serverId, yaml, step } -> RecipeApplyResponse
// Runs exactly one step through its existing route (same session and step-up).
export const recipeApplyRequestSchema = z.strictObject({
  serverId: serverIdSchema,
  yaml: recipeYamlSchema,
  step: z.number().int().min(0).max(499),
});
export const recipeApplyResponseSchema = z.strictObject({
  ok: z.literal(true),
  /** German result line. */
  message: z.string().max(300),
});
export type RecipeApplyResponse = z.infer<typeof recipeApplyResponseSchema>;
