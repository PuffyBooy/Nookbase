/** A fake Modrinth API (api.modrinth.com/v2) for the M24 extras tests. Never the network. */

export interface FakeProject {
  id: string;
  slug: string;
  title: string;
  description?: string;
  /** Versions: loaders + game versions + dependencies. */
  versions: {
    loaders: string[];
    gameVersions: string[];
    number?: string;
    size?: number;
    required?: string[];
    incompatible?: string[];
  }[];
}

const json = (v: unknown) =>
  new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } });

export interface FakeModrinth {
  calls: string[];
  fetch: (url: string) => Promise<Response>;
}

export function fakeModrinth(projects: FakeProject[]): FakeModrinth {
  const m: FakeModrinth = {
    calls: [],
    fetch: async (url) => {
      m.calls.push(url);
      const u = new URL(url);
      if (u.host !== 'api.modrinth.com') throw new Error('foreign host');
      const find = (ref: string) => projects.find((p) => p.id === ref || p.slug === ref);
      const ver = /^\/v2\/project\/([^/]+)\/version$/.exec(u.pathname);
      if (ver) {
        const p = find(decodeURIComponent(ver[1] ?? ''));
        if (!p) return new Response('', { status: 404 });
        const loaders = JSON.parse(u.searchParams.get('loaders') ?? '[]') as string[];
        const gv = JSON.parse(u.searchParams.get('game_versions') ?? '[]') as string[];
        return json(
          p.versions
            .filter(
              (v) =>
                loaders.every((l) => v.loaders.includes(l)) &&
                gv.every((g) => v.gameVersions.includes(g)),
            )
            .map((v, i) => ({
              id: `${p.id.slice(0, 4)}v${i}`,
              project_id: p.id,
              version_number: v.number ?? `1.0.${i}`,
              date_published: `2026-0${(i % 9) + 1}-01T00:00:00Z`,
              dependencies: [
                ...(v.required ?? []).map((id) => ({
                  project_id: id,
                  dependency_type: 'required',
                })),
                ...(v.incompatible ?? []).map((id) => ({
                  project_id: id,
                  dependency_type: 'incompatible',
                })),
              ],
              files: [
                {
                  url: `https://cdn.modrinth.com/data/${p.id}/versions/Ver${i}0000/${p.slug}-${i}.jar`,
                  filename: `${p.slug}-${i}.jar`,
                  primary: true,
                  size: v.size ?? 100_000,
                  hashes: { sha512: 'c'.repeat(128) },
                },
              ],
            })),
        );
      }
      const proj = /^\/v2\/project\/([^/]+)$/.exec(u.pathname);
      if (proj) {
        const p = find(decodeURIComponent(proj[1] ?? ''));
        return p
          ? json({ id: p.id, slug: p.slug, title: p.title })
          : new Response('', { status: 404 });
      }
      if (u.pathname === '/v2/search') {
        const q = (u.searchParams.get('query') ?? '').toLowerCase();
        const facets = JSON.parse(u.searchParams.get('facets') ?? '[]') as string[][];
        const flat = facets.flat();
        const loader = flat.find((f) => f.startsWith('categories:'))?.slice(11);
        const version = flat.find((f) => f.startsWith('versions:'))?.slice(9);
        return json({
          hits: projects
            .filter(
              (p) =>
                q === '' || `${p.slug} ${p.title} ${p.description ?? ''}`.toLowerCase().includes(q),
            )
            .filter((p) =>
              p.versions.some(
                (v) =>
                  (!loader || v.loaders.includes(loader)) &&
                  (!version || v.gameVersions.includes(version)),
              ),
            )
            .map((p) => ({
              project_id: p.id,
              slug: p.slug,
              title: p.title,
              description: p.description ?? `${p.title} mod`,
              downloads: 1000,
            })),
        });
      }
      if (u.pathname === '/v2/tag/game_version') return json([]);
      return new Response('', { status: 404 });
    },
  };
  return m;
}

/** A small catalogue: Fabric 1.21 mods with one dependency and one incompatibility. */
export const CATALOGUE: FakeProject[] = [
  {
    id: 'P7dR8mSH',
    slug: 'fabric-api',
    title: 'Fabric API',
    versions: [{ loaders: ['fabric'], gameVersions: ['1.21', '1.20.1'] }],
  },
  {
    id: 'gvQqBUqZ',
    slug: 'lithium',
    title: 'Lithium',
    versions: [{ loaders: ['fabric'], gameVersions: ['1.21'], required: ['P7dR8mSH'] }],
  },
  {
    id: 'uXXizFIs',
    slug: 'ferrite-core',
    title: 'FerriteCore',
    versions: [{ loaders: ['fabric'], gameVersions: ['1.21'] }],
  },
  {
    id: 'fQEb0iXm',
    slug: 'krypton',
    title: 'Krypton',
    versions: [{ loaders: ['fabric'], gameVersions: ['1.21'] }],
  },
  // Only for 1.20.1: excluded on 1.21.
  {
    id: 'nmDcB62a',
    slug: 'modernfix',
    title: 'ModernFix',
    versions: [{ loaders: ['fabric'], gameVersions: ['1.20.1'] }],
  },
  // Incompatible with Lithium.
  {
    id: 'VSNURh3q',
    slug: 'carpet',
    title: 'Carpet',
    versions: [{ loaders: ['fabric'], gameVersions: ['1.21'], incompatible: ['gvQqBUqZ'] }],
  },
  {
    id: 'nU0bVIaL',
    slug: 'chunky',
    title: 'Chunky',
    versions: [{ loaders: ['fabric', 'paper'], gameVersions: ['1.21'] }],
  },
  {
    id: 'l6YH9Als',
    slug: 'spark',
    title: 'spark',
    versions: [{ loaders: ['fabric', 'paper'], gameVersions: ['1.21'] }],
  },
  {
    id: 'swbUV1cr',
    slug: 'bluemap',
    title: 'BlueMap',
    description: 'web map',
    versions: [{ loaders: ['fabric', 'paper'], gameVersions: ['1.21'] }],
  },
];
