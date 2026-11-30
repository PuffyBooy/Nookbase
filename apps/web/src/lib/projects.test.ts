import { describe, expect, it } from 'vitest';
import { configFrom } from '../pages/projects/AddProjectDialog.js';
import { activeNavId } from '../nav.js';
import { modulesOfPath } from './modules.js';
import {
  domainStatus,
  domainText,
  kindText,
  nameFromRepo,
  parseVars,
  projectStatus,
  projectStatusText,
  varsText,
} from './projects.js';

const form = {
  kind: 'node' as const,
  worker: false,
  port: '3000',
  healthPath: '/',
  domain: '',
  public: false,
  autoDeploy: true,
};

describe('projects texts', () => {
  it('derives a project name from the repo link', () => {
    expect(nameFromRepo('https://github.com/name/My_App.git')).toBe('my-app');
    expect(nameFromRepo('git@github.com:name/homelab-bot.git')).toBe('bot');
    expect(nameFromRepo('https://git.example.org/a/b/x')).toBe('');
  });

  it('marks a running project whose last deploy failed as warn', () => {
    expect(projectStatus({ status: 'running', lastError: null })).toBe('ok');
    expect(projectStatus({ status: 'running', lastError: 'Build fehlgeschlagen' })).toBe('warn');
    expect(projectStatusText({ status: 'running', lastError: 'x' })).toMatch(/fehlgeschlagen/);
    expect(projectStatus({ status: 'failed', lastError: 'x' })).toBe('crit');
  });

  it('describes kind, port and domain state in German', () => {
    expect(kindText({ kind: 'node', worker: false, containerPort: 3000 })).toBe(
      'Node.js · Port 3000',
    );
    expect(kindText({ kind: 'python', worker: true, containerPort: null })).toMatch(
      /Hintergrunddienst/,
    );
    const ok = { dns: 'ok', cert: 'valid', proxy: 'ok' } as const;
    expect(domainStatus(ok)).toBe('ok');
    expect(domainText(ok)).toBe('DNS ok · Zertifikat gültig · Proxy aktiv');
    expect(domainStatus({ ...ok, proxy: 'refused' })).toBe('crit');
    expect(domainStatus({ ...ok, cert: 'pending' })).toBe('warn');
  });

  it('parses KEY=wert lines and refuses bad keys', () => {
    expect(parseVars('# c\nFOO=1\n\nBAR=a=b')).toEqual({ FOO: '1', BAR: 'a=b' });
    expect(parseVars('lower=1')).toBeNull();
    expect(parseVars('NOEQUALS')).toBeNull();
    expect(varsText({ B: '2', A: '1' })).toBe('A=1\nB=2');
  });

  it('builds the config from the form, default tailnet-only', () => {
    expect(configFrom(form)).toMatchObject({ containerPort: 3000, domain: null });
    expect(configFrom({ ...form, port: '0' })).toBe('Port 1–65535 angeben');
    expect(configFrom({ ...form, healthPath: 'x' })).toBe('Prüfpfad beginnt mit /');
    expect(configFrom({ ...form, worker: true, domain: 'a.example.com' })).toMatch(/Domain/);
    expect(configFrom({ ...form, worker: true })).toMatchObject({ containerPort: null });
    expect(configFrom({ ...form, domain: 'App.Example.com' })).toMatchObject({
      domain: { name: 'app.example.com', public: false },
    });
  });

  it('nav and module gate', () => {
    expect(activeNavId('/projects/abc')).toBe('projects');
    expect(modulesOfPath('/projects/abc')).toEqual(['projects']);
  });
});
