import {
  APP_CATEGORY_LABELS,
  type AppArch,
  type AppCategory,
  type AppSort,
  type AppTemplateSource,
} from './apps.js';

/**
 * M29 store search (shared by core and web, no dependency): name, id, keywords,
 * category and description, German and English ("passwort" finds Vaultwarden via
 * its keywords and the synonym table), tolerant to one typo (two in long words).
 *
 * Bounded work: the query is cut to 100 characters and 8 tokens of at most 30
 * characters; words of an entry are cut to 30 characters; the edit distance is
 * only computed for tokens of 4+ characters and stops early above the limit.
 */

export const SEARCH_MAX_QUERY = 100;
export const SEARCH_MAX_TOKENS = 8;
const MAX_TOKEN = 30;

/** Lower case, umlauts as ae/oe/ue/ss, accents removed, everything else a space. */
export function normalizeSearch(text: string): string {
  return text
    .slice(0, 2000)
    .toLowerCase()
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/ß/g, 'ss')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const words = (text: string): string[] =>
  normalizeSearch(text)
    .split(' ')
    .filter((w) => w !== '')
    .map((w) => w.slice(0, MAX_TOKEN));

/** Words that say nothing about the app ("password manager", "app für fotos"). */
const FILLER = new Set([
  'manager',
  'server',
  'app',
  'apps',
  'tool',
  'tools',
  'selfhosted',
  'self',
  'hosted',
  'alternative',
  'software',
  'fuer',
  'und',
  'ein',
  'eine',
  'einen',
  'der',
  'die',
  'das',
  'mit',
  'zum',
  'zur',
  'the',
  'an',
  'for',
  'and',
  'with',
  'of',
  'to',
]);

/**
 * Search tokens of a query (normalized, at least 2 characters, at most 8, filler
 * words dropped unless the query has nothing else).
 */
export function searchTokens(query: string): string[] {
  const all = rawTokens(query);
  const meaningful = all.filter((w) => !FILLER.has(w));
  return meaningful.length > 0 ? meaningful : all;
}

function rawTokens(query: string): string[] {
  const out: string[] = [];
  for (const w of words(query.slice(0, SEARCH_MAX_QUERY))) {
    if (w.length < 2 || out.includes(w)) continue;
    out.push(w);
    if (out.length >= SEARCH_MAX_TOKENS) break;
  }
  return out;
}

/** German <-> English words that templates do not always list themselves (normalized). */
const SYNONYM_GROUPS: readonly (readonly string[])[] = [
  ['passwort', 'passwoerter', 'kennwort', 'password', 'passwords', 'vault', 'tresor'],
  ['foto', 'fotos', 'bild', 'bilder', 'photo', 'photos', 'gallery', 'galerie'],
  ['musik', 'music', 'audio', 'lieder', 'songs'],
  ['film', 'filme', 'movie', 'movies', 'video', 'videos', 'kino'],
  ['serie', 'serien', 'series', 'tv', 'shows'],
  ['buch', 'buecher', 'book', 'books', 'ebook', 'ebooks', 'comics', 'manga'],
  ['hoerbuch', 'hoerbuecher', 'audiobook', 'audiobooks', 'podcast', 'podcasts'],
  ['rezept', 'rezepte', 'kochen', 'recipe', 'recipes', 'cooking'],
  ['notiz', 'notizen', 'note', 'notes', 'memo'],
  ['datei', 'dateien', 'file', 'files', 'cloud', 'sync'],
  ['dokument', 'dokumente', 'document', 'documents', 'pdf', 'scan'],
  ['werbung', 'werbeblocker', 'adblock', 'ads', 'dns'],
  ['ueberwachung', 'monitoring', 'monitor', 'uptime', 'status'],
  ['kamera', 'kameras', 'camera', 'cameras', 'nvr', 'video'],
  ['zuhause', 'haus', 'wohnung', 'home', 'smarthome'],
  ['nachrichten', 'news', 'rss', 'feed', 'feeds'],
  ['chat', 'messenger', 'nachricht', 'message'],
  ['benachrichtigung', 'push', 'notification', 'notifications'],
  ['sicherung', 'backup', 'backups'],
  ['spiel', 'spiele', 'game', 'games', 'minecraft'],
  ['finanzen', 'geld', 'budget', 'finance', 'money', 'konto'],
  ['suche', 'suchmaschine', 'search', 'searchengine'],
  ['wissen', 'wiki', 'knowledge', 'doku', 'documentation'],
  ['aufgaben', 'aufgabe', 'todo', 'tasks', 'kanban', 'projekte'],
  ['lesezeichen', 'bookmark', 'bookmarks', 'links'],
  ['ki', 'ai', 'llm', 'chatgpt', 'kuenstliche'],
  ['sprache', 'speech', 'voice', 'transkription', 'whisper'],
  ['download', 'downloader', 'torrent', 'usenet', 'herunterladen'],
  ['code', 'git', 'programmieren', 'entwicklung', 'development'],
  ['anmeldung', 'login', 'sso', 'auth', 'zweifaktor', '2fa', 'totp'],
  ['vpn', 'wireguard', 'tunnel'],
  ['proxy', 'reverseproxy', 'https', 'zertifikat'],
  ['karte', 'map', 'maps'],
  ['wetter', 'weather'],
  ['kalender', 'calendar', 'termine'],
];

const SYNONYMS: ReadonlyMap<string, readonly string[]> = (() => {
  const m = new Map<string, string[]>();
  for (const g of SYNONYM_GROUPS) {
    for (const w of g) m.set(w, [...(m.get(w) ?? []), ...g.filter((x) => x !== w)]);
  }
  return m;
})();

/**
 * Damerau-Levenshtein (optimal string alignment) distance of a and b, or
 * `limit + 1` as soon as it is certainly larger than `limit`.
 */
export function editDistance(a: string, b: string, limit: number): number {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  const n = a.length;
  const m = b.length;
  let prev2 = new Array<number>(m + 1).fill(0);
  let prev = Array.from({ length: m + 1 }, (_, j) => j);
  for (let i = 1; i <= n; i++) {
    const cur = new Array<number>(m + 1).fill(0);
    cur[0] = i;
    let rowMin = cur[0];
    for (let j = 1; j <= m; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min((prev[j] ?? 0) + 1, (cur[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        v = Math.min(v, (prev2[j - 2] ?? 0) + 1);
      }
      cur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > limit) return limit + 1;
    prev2 = prev;
    prev = cur;
  }
  return prev[m] ?? limit + 1;
}

/** How well `token` matches `word` (0 = not at all, 1 = exactly). */
function wordMatch(token: string, word: string): number {
  if (token === word) return 1;
  if (word.startsWith(token)) return 0.8;
  if (token.length < 4) return 0;
  const limit = token.length >= 8 ? 2 : 1;
  if (editDistance(token, word, limit) <= limit) return 0.6;
  // Typo in a prefix ("jelyf" for jellyfin).
  if (word.length > token.length && editDistance(token, word.slice(0, token.length), 1) <= 1) {
    return 0.45;
  }
  return 0;
}

export interface SearchEntry {
  id: string;
  name: string;
  description: string;
  category: AppCategory;
  keywords: readonly string[];
}

interface Indexed {
  fields: { weight: number; words: string[] }[];
}

/** Index per entry object (the web keeps the list; the core builds it per request). */
const INDEX = new WeakMap<SearchEntry, Indexed>();

function indexOf(e: SearchEntry): Indexed {
  const hit = INDEX.get(e);
  if (hit) return hit;
  const idx = buildIndex(e);
  INDEX.set(e, idx);
  return idx;
}

function buildIndex(e: SearchEntry): Indexed {
  return {
    fields: [
      { weight: 10, words: words(e.name) },
      { weight: 8, words: words(e.id.replace(/-/g, ' ')) },
      { weight: 6, words: e.keywords.flatMap(words) },
      { weight: 4, words: words(APP_CATEGORY_LABELS[e.category]) },
      { weight: 2, words: words(e.description) },
    ],
  };
}

function tokenScore(idx: Indexed, token: string): number {
  const alternatives: [string, number][] = [
    [token, 1],
    ...(SYNONYMS.get(token) ?? []).map((s): [string, number] => [s, 0.9]),
  ];
  let best = 0;
  for (const f of idx.fields) {
    for (const w of f.words) {
      for (const [alt, factor] of alternatives) {
        const s = wordMatch(alt, w) * factor * f.weight;
        if (s > best) best = s;
      }
    }
  }
  return best;
}

/** Score of an entry for the query tokens: 0 when one token matches nothing. */
export function searchScore(entry: SearchEntry, tokens: readonly string[]): number {
  const m = searchMatch(entry, tokens);
  return m.hits === tokens.length ? m.score : 0;
}

/** How many tokens match and their summed score. */
function searchMatch(
  entry: SearchEntry,
  tokens: readonly string[],
): { hits: number; score: number } {
  if (tokens.length === 0) return { hits: 0, score: 1 };
  const idx = indexOf(entry);
  let hits = 0;
  let score = 0;
  for (const t of tokens) {
    const s = tokenScore(idx, t);
    if (s > 0) {
      hits += 1;
      score += s;
    }
  }
  return { hits, score };
}

export interface StoreFilter {
  q?: string | undefined;
  category?: AppCategory | undefined;
  /** Only templates that run on this architecture. */
  arch?: AppArch | undefined;
  /** Only templates whose architectures overlap these (the own servers). */
  archAny?: readonly AppArch[] | undefined;
  maxRamMb?: number | undefined;
  installed?: boolean | undefined;
  noExceptions?: boolean | undefined;
  source?: AppTemplateSource | undefined;
  sort?: AppSort | undefined;
}

export interface StoreItem extends SearchEntry {
  arch: readonly AppArch[];
  minRamMb: number;
  installed: number;
  exceptions: readonly unknown[];
  source: AppTemplateSource;
  added: string | null;
  rank: number;
}

/** Filters, searches and sorts store items (pure; same result in core and web). */
export function filterTemplates<T extends StoreItem>(items: readonly T[], f: StoreFilter): T[] {
  const tokens = searchTokens(f.q ?? '');
  const scored: { item: T; score: number }[] = [];
  /** Entries that match only some tokens (fallback when no entry matches all). */
  const partial: { item: T; score: number; hits: number }[] = [];
  const need = Math.ceil(tokens.length / 2);
  for (const item of items) {
    if (f.category !== undefined && item.category !== f.category) continue;
    if (f.arch !== undefined && !item.arch.includes(f.arch)) continue;
    if (f.archAny !== undefined && !item.arch.some((a) => f.archAny?.includes(a))) continue;
    if (f.maxRamMb !== undefined && item.minRamMb > f.maxRamMb) continue;
    if (f.installed !== undefined && item.installed > 0 !== f.installed) continue;
    if (f.noExceptions === true && item.exceptions.length > 0) continue;
    if (f.source !== undefined && item.source !== f.source) continue;
    const m = searchMatch(item, tokens);
    if (tokens.length === 0 || m.hits === tokens.length) {
      scored.push({ item, score: m.score });
    } else if (m.hits >= need && m.hits > 0) {
      // Ranked by the number of matching tokens first.
      partial.push({ item, score: m.hits * 1000 + m.score, hits: m.hits });
    }
  }
  if (scored.length === 0) scored.push(...partial);
  const sort = f.sort ?? 'popular';
  const byRank = (a: T, b: T) => a.rank - b.rank || a.name.localeCompare(b.name, 'de');
  scored.sort((x, y) => {
    const a = x.item;
    const b = y.item;
    switch (sort) {
      case 'name':
        return a.name.localeCompare(b.name, 'de') || a.id.localeCompare(b.id);
      case 'ram':
        return a.minRamMb - b.minRamMb || byRank(a, b);
      case 'new':
        return (b.added ?? '').localeCompare(a.added ?? '') || byRank(a, b);
      case 'popular':
        // With a query the best match comes first; ties keep the repo order.
        return (tokens.length > 0 ? y.score - x.score : 0) || byRank(a, b);
    }
  });
  return scored.map((s) => s.item);
}
