import { describe, expect, it } from 'vitest';
import { server } from '../../test-fixtures.js';
import { rackOrder, rackStatus, unitHeight } from './RackPage.js';

describe('rack view', () => {
  it('puts problems on top, home servers before cloud, then by name', () => {
    const list = [
      server({ id: 'a', name: 'raspi', network: 'home' }),
      server({ id: 'b', name: 'oracle-a1', network: 'cloud', status: 'warn' }),
      server({ id: 'c', name: 'heimserver', network: 'home' }),
      server({ id: 'd', name: 'vps', network: 'vps' }),
      server({ id: 'e', name: 'old', network: 'home', connected: false }),
    ];
    expect(rackOrder(list).map((s) => s.name)).toEqual([
      'oracle-a1',
      'heimserver',
      'raspi',
      'vps',
      'old',
    ]);
  });

  it('shows a disconnected server as OFF and home servers as 2U', () => {
    expect(rackStatus(server({ connected: false, status: 'ok' }))).toBe('off');
    expect(unitHeight(server({ network: 'home' }))).toBe(2);
    expect(unitHeight(server({ network: 'cloud' }))).toBe(1);
  });
});
