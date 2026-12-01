import type { StartLayout } from '@hz/shared';

/** Blocks of the overview, in the order of the standard layout (M42 start page presets). */
export type OverviewSection =
  | 'briefing'
  | 'problems'
  | 'newDevices'
  | 'alerts'
  | 'internetDown'
  | 'servers'
  | 'top'
  | 'storage'
  | 'gamesChecks'
  | 'githubContainers'
  | 'network'
  | 'home';

const LAYOUTS: Record<StartLayout, readonly OverviewSection[]> = {
  standard: [
    'briefing',
    'problems',
    'newDevices',
    'alerts',
    'internetDown',
    'servers',
    'top',
    'storage',
    'gamesChecks',
    'githubContainers',
    'network',
    'home',
  ],
  // No briefing, no "Wer frisst gerade?", no storage and no new devices.
  compact: [
    'problems',
    'alerts',
    'internetDown',
    'servers',
    'gamesChecks',
    'githubContainers',
    'network',
    'home',
  ],
  games: [
    'problems',
    'alerts',
    'gamesChecks',
    'briefing',
    'internetDown',
    'servers',
    'top',
    'githubContainers',
    'storage',
    'network',
    'home',
    'newDevices',
  ],
  home: [
    'problems',
    'alerts',
    'home',
    'internetDown',
    'network',
    'briefing',
    'servers',
    'top',
    'gamesChecks',
    'githubContainers',
    'storage',
    'newDevices',
  ],
};

/** Order of the overview blocks for a start page preset. Tiles are never invented here. */
export function layoutOrder(layout: StartLayout): readonly OverviewSection[] {
  return LAYOUTS[layout];
}
