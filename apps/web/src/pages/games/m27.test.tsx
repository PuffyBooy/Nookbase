import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type {
  AutoscaleResponse,
  CatalogEntry,
  ModpackPreview,
  WorldListResponse,
} from '@hz/shared';
import {
  autoscaleKey,
  bestPlacement,
  catalogArt,
  packLine,
  worldNameOf,
  worldsKey,
} from '../../lib/gamePlus.js';
import { game, template } from '../../test-fixtures.js';
import { CatalogGrid, runsOnText } from './CatalogGrid.js';
import { GameAutoscaleTab, ruleOf } from './GameAutoscaleTab.js';
import { GameWorldsTab } from './GameWorldsTab.js';
import { overridesText, previewSummary } from './PackImportTile.js';
import { QuickOrderTile, ramOptions } from './QuickOrderTile.js';

function html(el: ReactElement, seed: (qc: QueryClient) => void = () => {}): string {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  seed(qc);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <MemoryRouter>{el}</MemoryRouter>
    </QueryClientProvider>,
  ).replace(/<!-- -->/g, '');
}

const entry: CatalogEntry = {
  id: 'minecraft-java',
  name: 'Minecraft Java',
  summary: 'Survival, Kreativ und Modpacks',
  players: 10,
  ramMinGb: 2,
  ramRecommendedGb: 6,
  arch: ['amd64', 'arm64'],
  mods: true,
  worlds: true,
  presets: [
    {
      id: 'modded-neoforge',
      name: 'Modded (NeoForge)',
      description: 'NeoForge 1.21.1 für große Modpacks',
      ramGb: 8,
      values: { TYPE: 'NEOFORGE', MEMORY: '8G' },
      autoStopMinutes: 30,
      backupText: 'Backup täglich 04:30',
    },
  ],
  placements: [
    {
      kind: 'server',
      serverId: 'pi',
      name: 'Pi',
      fits: false,
      freeRamBytes: 1,
      reason: 'nur 1,0 GB frei',
    },
    {
      kind: 'server',
      serverId: 'home',
      name: 'Heimserver',
      fits: true,
      freeRamBytes: 9e9,
      reason: null,
    },
  ],
  runsOn: ['Heimserver', 'Pi'],
};

describe('M27 catalog', () => {
  it('neutral tiles: deterministic, mirrored, two letters, no images', () => {
    const a = catalogArt('minecraft-java', 'Minecraft Java');
    expect(a).toEqual(catalogArt('minecraft-java', 'Minecraft Java'));
    expect(a.mono).toBe('MJ');
    expect(catalogArt('valheim', 'Valheim').mono).toBe('VA');
    for (const [x, y] of a.cells) {
      if (x < 2) expect(a.cells).toContainEqual([4 - x, y]);
    }
    const out = html(<CatalogGrid entries={[entry]} onPick={() => {}} />);
    expect(out).toContain('hz-tpl-name');
    expect(out).toContain('RAM 6 GB');
    expect(out).toContain('10 Spieler');
    expect(out).toContain('läuft auf Heimserver, Pi');
    // Official pictures only through the core, never a foreign host.
    expect(out).not.toMatch(/https?:/);
    for (const m of out.matchAll(/<img[^>]*src="([^"]*)"/g))
      expect(m[1]).toMatch(/^\/api\/media\//);
  });

  it('best placement is the first fitting server', () => {
    expect(bestPlacement(entry)?.serverId).toBe('home');
    const none = { ...entry, placements: entry.placements.slice(0, 1) };
    expect(runsOnText(none)).toEqual({ text: 'nur 1,0 GB frei', fits: false });
  });

  it('order tile: profiles, rule advice, Bestellen; AI button only with the module', () => {
    const tpl = template({
      id: 'minecraft-java',
      fields: [
        { key: 'MEMORY', label: 'RAM', type: 'select', options: ['4G', '6G', '8G'], default: '6G' },
      ],
    });
    expect(ramOptions(tpl)).toEqual(['4G', '6G', '8G']);
    const props = {
      entry,
      tpl,
      presetId: 'modded-neoforge',
      ram: '6G',
      pending: false,
      onPreset: () => {},
      onRam: () => {},
      onOrder: () => {},
    };
    const out = html(<QuickOrderTile {...props} aiOn={false} />);
    expect(out).toContain('Modded (NeoForge)');
    expect(out).toContain('aria-checked="true"');
    expect(out).toContain('Backup täglich 04:30');
    expect(out).toContain('Empfohlen 6 GB: 6 GB.');
    expect(out).toContain('Bestellen');
    expect(out).not.toContain('KI fragen');
    expect(html(<QuickOrderTile {...props} aiOn />)).toContain('KI fragen (optional)');
  });
});

describe('M27 modpacks, worlds, autoscale', () => {
  it('pack texts', () => {
    const p = {
      mods: [{}, {}],
      diff: { added: ['a'], removed: [], updated: ['b', 'c'] },
      totalBytes: 2 * 1024 * 1024,
      loader: 'neoforge',
      loaderVersion: '21.1.77',
      gameVersion: '1.21.1',
    } as unknown as ModpackPreview;
    expect(previewSummary(p)).toMatch(/^2 Mods · 1 neu, 2 aktualisiert · 2/);
    expect(packLine(p)).toBe('NeoForge 21.1.77 · Minecraft 1.21.1');
    expect(overridesText({ files: 5, bytes: 10, configFiles: 3 })).toBe(
      '3 Konfigurationsdateien werden übernommen, 2 andere Dateien nicht (nur config/ und defaultconfigs/).',
    );
    expect(overridesText({ files: 1, bytes: 1, configFiles: 1 })).toBe(
      '1 Konfigurationsdatei wird übernommen.',
    );
  });

  it('world folder names from the label', () => {
    expect(worldNameOf('Insel am Meer')).toBe('insel-am-meer');
    expect(worldNameOf('Straße Ü')).toBe('strasse-u');
    expect(worldNameOf('../..')).toBe('');
    expect(worldNameOf('x'.repeat(50))).toHaveLength(32);
  });

  it('worlds tab lists worlds; the active and the main world cannot be deleted', () => {
    const g = game({ id: 'game-0001' });
    const data: WorldListResponse = {
      supported: true,
      job: null,
      worlds: [
        {
          name: 'world',
          label: 'Hauptwelt',
          active: false,
          seed: '',
          type: 'normal',
          createdAt: '2026-01-01T00:00:00.000Z',
          generated: true,
        },
        {
          name: 'insel',
          label: 'Insel',
          active: true,
          seed: '42',
          type: 'large_biomes',
          createdAt: '2026-01-02T00:00:00.000Z',
          generated: true,
        },
      ],
    };
    const out = html(<GameWorldsTab game={g} />, (qc) => qc.setQueryData(worldsKey(g.id), data));
    expect(out).toContain('Insel');
    expect(out).toContain('Große Biome');
    expect(out).toContain('aktiv');
    expect(out.match(/Aktivieren/g)).toHaveLength(1);
    expect(out).not.toContain('Löschen');
  });

  it('autoscale: rule checks and the hint without an Azure machine', () => {
    const base = {
      enabled: true,
      upPlayers: '5',
      upTpsBelow: '',
      upMinutes: '5',
      downPlayersBelow: '2',
      downMinutes: '30',
      bigServerId: 'azure',
      smallServerId: 'home',
      moveWhen: 'empty' as const,
      moveTime: '04:00',
      announce: true,
    };
    expect(ruleOf(base)).toMatchObject({ ok: true, rule: { upPlayers: 5, upTpsBelow: null } });
    expect(ruleOf({ ...base, upPlayers: '' })).toEqual({
      ok: false,
      error: 'Spieler- oder TPS-Regel fehlt.',
    });
    expect(ruleOf({ ...base, smallServerId: 'azure' })).toMatchObject({ ok: false });
    const g = game({ id: 'game-0001' });
    const data: AutoscaleResponse = {
      rule: null,
      machines: [],
      state: {
        position: 'small',
        pending: null,
        since: null,
        blocked: null,
        lastMoveAt: null,
        lastText: null,
        status: 'off',
        text: 'Keine Regel.',
      },
    };
    const out = html(<GameAutoscaleTab game={g} />, (qc) =>
      qc.setQueryData(autoscaleKey(g.id), data),
    );
    expect(out).toContain('Noch keine Azure-Maschine.');
  });
});
