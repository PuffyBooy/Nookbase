/**
 * A tab or installed app keeps the JavaScript it loaded, even after the core was updated
 * (`install.sh update`). Its schemas then no longer match the core's answers, and pages
 * show "Antwort der Zentrale unerwartet". Here a newer build takes over by itself:
 *
 * - when a new service worker takes control (a newer build was installed), the page
 *   reloads once, so it runs the build that matches the core;
 * - a response that does not match the schema asks the service worker to look for a
 *   newer build at once (it would otherwise only check on the next navigation).
 */

let reloading = false;

export function initAppUpdate(): void {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  // The very first install also takes control: no reload then (nothing old is running).
  if (!navigator.serviceWorker.controller) return;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloading) return;
    reloading = true;
    window.location.reload();
  });
}

/** Called on `bad_response`: check for a newer build now (no-op without a worker). */
export function checkForNewBuild(): void {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  void navigator.serviceWorker
    .getRegistration()
    .then((reg) => reg?.update())
    .catch(() => undefined);
}
