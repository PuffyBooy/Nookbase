/*
 * Push handling for the service worker. Loaded by the generated Workbox worker via
 * importScripts (vite.config.ts, workbox.importScripts), so precaching stays as it is.
 * Plain script, no modules: it runs inside the service worker global scope.
 *
 * Payload: pushPayloadSchema from packages/shared/src/api/push.ts
 * ({ title, body, level, url, tag, image? }). The text is the same as the alert.
 * `image` (M31 door ring) is a path of a snapshot in this app: the worker fetches it
 * with the session cookie (same origin) and shows it in the notification.
 */

const HZ_LEVELS = ['ok', 'info', 'warn', 'crit'];
const HZ_FALLBACK_PATH = '/alerts';
const HZ_IMAGE_PATH = /^\/api\/door\/images\/\d{13}-[A-Za-z0-9_-]{16}$/;
const HZ_IMAGE_MAX_BYTES = 2 * 1024 * 1024;
const HZ_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

/** Same rules as pushPayloadSchema. Returns null for anything else. */
function hzParsePayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { title, body, level, url, tag, image } = raw;
  const keys = Object.keys(raw);
  if (keys.some((k) => !['title', 'body', 'level', 'url', 'tag', 'image'].includes(k))) {
    return null;
  }
  if (image !== undefined && (typeof image !== 'string' || !HZ_IMAGE_PATH.test(image))) {
    return null;
  }
  if (typeof title !== 'string' || title.length > 200) return null;
  if (typeof body !== 'string' || body.length > 1000) return null;
  if (!HZ_LEVELS.includes(level)) return null;
  if (typeof url !== 'string' || !url.startsWith('/') || url.length > 200) return null;
  if (typeof tag !== 'string' || tag.length > 200) return null;
  return image === undefined
    ? { title, body, level, url, tag }
    : { title, body, level, url, tag, image };
}

/**
 * The snapshot as a data: URL, or null. Only the exact image path of this origin, only
 * JPEG/PNG/WebP, at most 2 MiB, at most 4 s. Any failure: the notification has no image.
 */
async function hzFetchImage(path) {
  if (typeof path !== 'string' || !HZ_IMAGE_PATH.test(path)) return null;
  try {
    const res = await fetch(new URL(path, self.location.origin).href, {
      credentials: 'same-origin',
      redirect: 'error',
      signal: AbortSignal.timeout(4000),
    });
    const type = (res.headers.get('content-type') || '').split(';')[0].trim();
    if (!res.ok || !HZ_IMAGE_TYPES.includes(type)) return null;
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.length === 0 || buf.length > HZ_IMAGE_MAX_BYTES) return null;
    let bin = '';
    for (let i = 0; i < buf.length; i += 0x8000) {
      bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    }
    return `data:${type};base64,${btoa(bin)}`;
  } catch {
    return null;
  }
}

function hzHasControlChars(s) {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
}

/**
 * Only paths inside this app may be opened from a notification. Anything that would
 * leave the origin ("//evil", "/\\evil", "https://…", "javascript:") becomes /alerts.
 * Returns a path (pathname + search + hash) on `origin`.
 */
function hzSafePath(url, origin) {
  if (typeof url !== 'string' || !url.startsWith('/') || url.length > 200) {
    return HZ_FALLBACK_PATH;
  }
  if (url.startsWith('//') || url.includes('\\') || hzHasControlChars(url)) {
    return HZ_FALLBACK_PATH;
  }
  let parsed;
  try {
    parsed = new URL(url, origin);
  } catch {
    return HZ_FALLBACK_PATH;
  }
  if (parsed.origin !== origin) return HZ_FALLBACK_PATH;
  return parsed.pathname + parsed.search + parsed.hash;
}

function hzReadPush(event) {
  if (!event.data) return null;
  try {
    return hzParsePayload(event.data.json());
  } catch {
    return null;
  }
}

/** Options for showNotification. crit stays until it is touched. */
function hzNotification(payload) {
  if (!payload) {
    // A push must always show something (userVisibleOnly).
    return {
      title: 'Homelab-Zentrale',
      options: {
        body: 'Neue Meldung. Details in der Zentrale unter Meldungen.',
        tag: 'hz-generic',
        icon: '/icons/icon-192.png',
        badge: '/icons/icon-192.png',
        data: { url: HZ_FALLBACK_PATH },
      },
    };
  }
  return {
    title: payload.title,
    options: {
      body: payload.body,
      tag: payload.tag,
      // An OK for the same tag replaces the CRIT and should be noticed.
      renotify: !!payload.tag,
      requireInteraction: payload.level === 'crit',
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      data: { url: payload.url, level: payload.level },
    },
  };
}

async function hzOpen(path) {
  const origin = self.location.origin;
  const target = new URL(hzSafePath(path, origin), origin).href;
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const same = windows.filter((c) => {
    try {
      return new URL(c.url).origin === origin;
    } catch {
      return false;
    }
  });
  const client = same.find((c) => c.focused) || same[0];
  if (client) {
    try {
      const focused = await client.focus();
      if (focused && 'navigate' in focused && focused.url !== target) {
        await focused.navigate(target);
      }
      return;
    } catch {
      // Not controlled by this worker: open a new window instead.
    }
  }
  await self.clients.openWindow(target);
}

async function hzShow(payload) {
  const n = hzNotification(payload);
  if (payload && payload.image) {
    const img = await hzFetchImage(payload.image);
    if (img) n.options.image = img;
  }
  await self.registration.showNotification(n.title, n.options);
}

self.addEventListener('push', (event) => {
  event.waitUntil(hzShow(hzReadPush(event)));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data;
  const url = data && typeof data === 'object' ? data.url : undefined;
  event.waitUntil(hzOpen(url));
});
