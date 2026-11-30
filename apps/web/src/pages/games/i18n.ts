import { defineDict } from '../../i18n/dict.js';

/**
 * Game servers folder (M42). Part 1 only translated the overview tile and the
 * "stopped" sentence (lib/gameFeatures.ts); the rest of the folder is part 2 and
 * extends this dictionary.
 */
export const gamesDict = defineDict({
  en: {
    tileTitle: 'Game servers',
    all: 'All game servers',
    create: 'New game server',
    more: '+{n} more · all game servers',
    noneYet: 'No game servers yet.',
    oneAsleep: 'The game server is asleep.',
    oneStopped: 'The game server is stopped.',
    allAsleep: 'All {n} game servers are asleep.',
    allOffOneAsleep: 'All {n} game servers are off · 1 asleep.',
    allOffSomeAsleep: 'All {n} game servers are off · {asleep} asleep.',
    allStopped: 'All {n} game servers are stopped.',
  },
  de: {
    tileTitle: 'Gameserver',
    all: 'Alle Gameserver',
    create: 'Neuer Gameserver',
    more: '+{n} weitere · alle Gameserver',
    noneYet: 'Noch keine Gameserver.',
    oneAsleep: 'Der Gameserver schläft.',
    oneStopped: 'Der Gameserver ist gestoppt.',
    allAsleep: 'Alle {n} Gameserver schlafen.',
    allOffOneAsleep: 'Alle {n} Gameserver sind aus · 1 schläft.',
    allOffSomeAsleep: 'Alle {n} Gameserver sind aus · {asleep} schlafen.',
    allStopped: 'Alle {n} Gameserver sind gestoppt.',
  },
});
