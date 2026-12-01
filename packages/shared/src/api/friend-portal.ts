import { z } from 'zod';
import { friendPortalAccountSchema } from './accounts.js';
import { friendOverviewResponseSchema } from './friends.js';
import { sharePrintJobSchema } from './printer-jobs.js';
import { sharePlayerNameSchema } from './share.js';

/**
 * M38 Freunde-Portal (docs/M38-M39B-PLAN.md): one page for a friend, reached through the
 * friend's own link (M26). Everything the friend has in one answer: their game servers
 * (status and rights), their print jobs and quota (M30), things shared with them
 * (hosted projects, M39 Teil 2) and their redeemed invitations. Built only from the
 * friend's own grants and accesses: no server, address, admin data or other friend.
 *
 * GET /s/api/friend/portal (tailnet) and /api/share-gateway/friend/portal (gateway),
 * friend token in `Authorization: Share <token>`, never X-Share-Game -> FriendPortal.
 */

export const friendPortalProjectSchema = z.strictObject({
  name: z.string().max(64),
  status: z.enum(['up', 'warn', 'down', 'off']),
  /** German ("Läuft", "Wird bereitgestellt" …). */
  statusText: z.string().max(40),
  /** Only a public https URL (never a tailnet address). */
  url: z.string().max(300).nullable(),
  expiresAt: z.iso.datetime().nullable(),
});

export const friendPortalSchema = z.strictObject({
  person: z.string(),
  /** M44: the account (null user name: no login yet, the page offers to make one). */
  account: friendPortalAccountSchema,
  expiresAt: z.iso.datetime().nullable(),
  minecraftName: sharePlayerNameSchema.nullable(),
  games: friendOverviewResponseSchema.shape.games,
  /** M26c: create quota at a glance (null: the friend may not create servers). */
  quota: z
    .strictObject({
      maxServers: z.number().int(),
      usedServers: z.number().int().min(0),
      maxRamGb: z.number().int(),
      usedRamGb: z.number().int().min(0),
    })
    .nullable(),
  /** Print jobs of the friend (game grants with `print` and the own print access). */
  print: z
    .strictObject({
      available: z.boolean(),
      perWeek: z.number().int().min(0),
      usedThisWeek: z.number().int().min(0),
      /** Own print access and the page is in the tailnet (uploads never pass the gateway). */
      canUpload: z.boolean(),
      /** The own print access (friend/print); false: only game grants with `print`. */
      own: z.boolean(),
      jobs: z.array(sharePrintJobSchema).max(50),
    })
    .nullable(),
  projects: z.array(friendPortalProjectSchema).max(50),
  /** The friend's redeemed invitations (newest first). */
  invitations: z
    .array(
      z.strictObject({
        kind: z.enum(['game', 'print', 'project']),
        target: z.string().max(80),
        redeemedAt: z.iso.datetime(),
        /** End of the granted right, null: no end. */
        expiresAt: z.iso.datetime().nullable(),
        active: z.boolean(),
      }),
    )
    .max(50),
});
export type FriendPortal = z.infer<typeof friendPortalSchema>;
