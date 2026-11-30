import { T0 } from './helpers.js';
import type { Received } from './agent-helpers.js';
import { info } from './container-helpers.js';

/** M39 Aufräumen: fake agent answers for the docker lists and the system cleanup. */

const DAY = 24 * 60 * 60_000;

export const IMG_FREE = 'sha256:' + 'a'.repeat(64);
export const IMG_USED = 'sha256:' + 'b'.repeat(64);

/** Free text from the agent: must never reach a comfort response. */
export const AGENT_TEXT = 'agent-says-hello-m39';

export function tidyReplies(
  over: {
    volumeUsers?: () => string[];
    imageUsers?: () => number;
    /** Leave docker.images unanswered (a preview that keeps running). */
    silentImages?: () => boolean;
  } = {},
) {
  return (m: Received): Record<string, unknown> | null | 'silent' => {
    const ok = (data: unknown) => ({ type: 'rpc.result', id: m.id, ok: true, data });
    switch (m.action) {
      case 'docker.images':
        if (over.silentImages?.()) return 'silent';
        return ok({
          images: [
            {
              id: IMG_FREE,
              tags: ['nginx:1.25'],
              sizeBytes: 150_000_000,
              createdAt: new Date(T0 - 90 * DAY).toISOString(),
              containers: over.imageUsers?.() ?? 0,
              dangling: false,
              protected: false,
            },
            {
              id: IMG_USED,
              tags: ['nextcloud:29'],
              sizeBytes: 900_000_000,
              createdAt: new Date(T0 - DAY).toISOString(),
              containers: 1,
              dangling: false,
              protected: false,
            },
          ],
        });
      case 'docker.volumes':
        return ok({
          volumes: [
            {
              name: 'old_data',
              driver: 'local',
              createdAt: null,
              sizeBytes: 2_000_000,
              containers: over.volumeUsers?.() ?? [],
              composeProject: null,
              protected: false,
            },
            {
              name: 'nc_data',
              driver: 'local',
              createdAt: null,
              sizeBytes: 9_000_000,
              containers: ['nextcloud'],
              composeProject: 'nc',
              protected: false,
            },
          ],
        });
      case 'system.cleanupPreview':
        return ok({
          items: [
            { kind: 'apt-cache', bytes: 50_000_000, detail: AGENT_TEXT },
            { kind: 'docker-images', bytes: 150_000_000 },
            { kind: 'journal', bytes: 0 },
          ],
          totalBytes: 200_000_000,
        });
      case 'system.cleanup':
        return ok({ freedBytes: 50_000_000 });
      default:
        return null;
    }
  };
}

export const TIDY_CONTAINERS = [
  info('nextcloud', { composeProject: 'nc' }),
  info('old', { state: 'exited', exitCode: 0, statusText: AGENT_TEXT }),
  info('crashed', { state: 'exited', exitCode: 1 }),
  info('hz-updater', { state: 'exited', exitCode: 0, role: 'updater' }),
  info('mc', { state: 'exited', exitCode: 0, game: 'mc' }),
];
