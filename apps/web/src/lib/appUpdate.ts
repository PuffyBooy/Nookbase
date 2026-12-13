/**
 * A tab or installed app keeps the JavaScript it loaded, even after the core was updated
 * (`install.sh update`). Its schemas then no longer match the core's answers, and pages
 * show "Antwort der Zentrale unerwartet". Here a newer build takes over by itself:
 *
 * - when a new service worker takes control (a newer build was installed), the page
 *   reloads once, so it runs the build that matches the core;
 * - a response that does not match the schema asks the service worker to look for a
 *   newer build at once (it would otherwise only check on the next navigation) and
 *   reloads once it is active.
 */

let reloading = false;

function reloadOnce(): void {
  if (reloading) return;
  reloading = true;
  window.location.reload();
}

export function initAppUpdate(): void {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  // The very first install also takes control: no reload then (nothing old is running).
  if (!navigator.serviceWorker.controller) return;
  navigator.serviceWorker.addEventListener('controllerchange', reloadOnce);
}

/**
 * Called on `bad_response`: check for a newer build now (no-op without a worker). When
 * one is found, wait until it is active and reload once, so the page runs the build
 * that fits the core. This does not rely on `controllerchange` (a tab that opened before
 * the first worker took control never listens for it). Without a newer build nothing
 * reloads: the mismatch is real and the error stays visible (no reload loop).
 */
export function checkForNewBuild(): void {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  void navigator.serviceWorker
    .getRegistration()
    .then(async (reg) => {
      if (!reg) return;
      await reg.update();
      const next = reg.installing ?? reg.waiting;
      if (!next) return;
      // A worker that waits (another tab holds the old one) is told to take over now.
      if (next.state === 'installed') next.postMessage({ type: 'SKIP_WAITING' });
      if (await becomesActive(next)) reloadOnce();
    })
    .catch(() => undefined);
}

function becomesActive(worker: ServiceWorker): Promise<boolean> {
  return new Promise((resolve) => {
    const check = (): boolean => {
      if (worker.state === 'activated') resolve(true);
      else if (worker.state === 'redundant') resolve(false);
      else return false;
      return true;
    };
    if (check()) return;
    worker.addEventListener('statechange', () => void check());
  });
}
