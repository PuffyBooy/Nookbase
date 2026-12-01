import { useState, type CSSProperties, type ReactElement } from 'react';
import type { MediaVariant } from '@hz/shared';
import { monogram } from '../lib/appstore.js';

/**
 * Cover for a game server or a game in the store. The official picture comes through the
 * core (/api/media, loaded from Steam at runtime, never part of the repository). Until it
 * has loaded, or when there is none (Minecraft, pictures switched off), each game gets its
 * own colours and pattern with the game name on top. Unknown games get colours from a
 * hash of their id, so a cover never changes between visits.
 */
const PALETTE: Record<string, readonly [string, string, string]> = {
  'minecraft-java': ['#3f7d3a', '#8bc34a', '#6d4c2f'],
  'minecraft-bedrock': ['#2f6d5a', '#7fd1a8', '#5a3d27'],
  valheim: ['#1f3a5a', '#d08a3a', '#0e1f33'],
  terraria: ['#2a4f8f', '#7cc4ff', '#2e7d32'],
  factorio: ['#4a3b2a', '#f5a524', '#2a221a'],
  satisfactory: ['#5a3a1a', '#ff9f1c', '#1d2d44'],
  palworld: ['#2d6a8f', '#a8e6ff', '#f2c14e'],
  enshrouded: ['#2a2350', '#9b7bff', '#140f2e'],
  'v-rising': ['#4a1020', '#e04f5f', '#1a0810'],
  rust: ['#5a2a1a', '#d0603a', '#2a1610'],
  'ark-se': ['#2f4a2a', '#9ccc65', '#4e342e'],
  cs2: ['#3a3f4a', '#f0b232', '#1c1f26'],
  'project-zomboid': ['#3a1a1a', '#c0392b', '#1a1a1a'],
};

function hashHue(s: string): number {
  let h = 0;
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h % 360;
}

export function coverColors(id: string): readonly [string, string, string] {
  const known = PALETTE[id];
  if (known) return known;
  const hue = hashHue(id);
  return [`hsl(${hue} 45% 28%)`, `hsl(${(hue + 40) % 360} 70% 62%)`, `hsl(${hue} 40% 14%)`];
}

/** Pattern per game, picked from its id, so different games look different. */
function pattern(id: string, [base, light, deep]: readonly [string, string, string]): string {
  switch (hashHue(id) % 4) {
    case 0:
      return `radial-gradient(circle at 72% 28%, ${light} 0 16%, transparent 17%), linear-gradient(180deg, ${base} 0 62%, ${deep} 62%)`;
    case 1:
      return `repeating-linear-gradient(135deg, ${base} 0 14px, ${light} 14px 17px), ${deep}`;
    case 2:
      return `linear-gradient(160deg, transparent 0 55%, ${deep} 55%), radial-gradient(circle at 30% 35%, ${light} 0 22%, ${base} 23%)`;
    default:
      return `repeating-linear-gradient(90deg, transparent 0 18px, rgba(0,0,0,.2) 18px 20px), linear-gradient(180deg, ${light} 0 48%, ${base} 48% 78%, ${deep} 78%)`;
  }
}

export function GameCover({
  id,
  title,
  className,
  photo = 'cover',
}: {
  /** Template id ("minecraft-java"), or any stable id. */
  id: string;
  /** Shown on the generated cover; empty for a cover without text. */
  title?: string | undefined;
  className?: string | undefined;
  /** Which official picture to show over the pattern; null for the pattern only. */
  photo?: MediaVariant | null;
}): ReactElement {
  const [state, setState] = useState<'loading' | 'shown' | 'none'>('loading');
  const style: CSSProperties = { background: pattern(id, coverColors(id)) };
  return (
    <span
      className={`app-cover${className ? ` ${className}` : ''}`}
      style={style}
      aria-hidden={true}
      data-photo={state === 'shown' ? 'yes' : undefined}
    >
      {photo && state !== 'none' ? (
        <img
          className="app-cover-photo"
          src={`/api/media/game/${encodeURIComponent(id)}/${photo}`}
          alt=""
          loading="lazy"
          decoding="async"
          onLoad={() => setState('shown')}
          onError={() => setState('none')}
        />
      ) : null}
      {title && state !== 'shown' ? <span className="app-cover-title">{title}</span> : null}
    </span>
  );
}

/** Logo of an app from the store (dashboard-icons through the core), or its initials. */
export function AppIcon({
  id,
  name,
  className,
}: {
  id: string;
  name: string;
  className?: string | undefined;
}): ReactElement {
  const [failed, setFailed] = useState(false);
  const [base] = coverColors(id);
  const initials = monogram(name);
  return (
    <span className={`app-icon${className ? ` ${className}` : ''}`} aria-hidden={true}>
      {failed ? (
        <span className="app-icon-mono" style={{ background: base }}>
          {initials}
        </span>
      ) : (
        <img
          src={`/api/media/app/${encodeURIComponent(id)}/icon`}
          alt=""
          loading="lazy"
          decoding="async"
          onError={() => setFailed(true)}
        />
      )}
    </span>
  );
}

/** Up to four official screenshots of a game; pictures that do not exist drop out. */
export function GameShots({ id }: { id: string }): ReactElement {
  const [gone, setGone] = useState<readonly number[]>([]);
  const shots = [0, 1, 2, 3].filter((i) => !gone.includes(i));
  return (
    <div className="app-shots" aria-hidden={true} hidden={shots.length === 0}>
      {shots.map((i) => (
        <img
          key={i}
          className="app-shot"
          src={`/api/media/game/${encodeURIComponent(id)}/shot-${i}`}
          alt=""
          loading="lazy"
          decoding="async"
          onError={() => setGone((g) => [...g, i])}
        />
      ))}
    </div>
  );
}
