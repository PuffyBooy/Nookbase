/** Opens the command palette (Ctrl K) from anywhere, e.g. the search field on the start page. */
export const OPEN_PALETTE_EVENT = 'hz:open-palette';

export function openPalette(): void {
  window.dispatchEvent(new Event(OPEN_PALETTE_EVENT));
}
