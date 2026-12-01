import {
  MODPACK_CATEGORIES,
  MODPACK_CATEGORY_LABEL,
  type GameSummary,
  type ModpackCategory,
  type ModpackPlanResponse,
} from '@hz/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactElement } from 'react';
import { Alert, Badge, Button, Tile } from '@hz/ui';
import { Dialog } from '../../components/Dialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { errorText } from '../../lib/errors.js';
import { formatBytes } from '../../lib/format.js';
import { modsKey } from '../../lib/gameFeatures.js';
import { useModules } from '../../lib/useModules.js';
import { installModpack, planModpack, planSummary } from '../../lib/wishes.js';
import { aiErrorText } from '../suggestions/SuggestionsPage.js';
import { PackImportTile } from './PackImportTile.js';
import { useT } from '../../i18n/dict.js';
import { gameShareDict } from './i18n.js';

const REASON_TEXT = {
  block: 'reasonBlock',
  ai: 'reasonAi',
  dependency: 'reasonDependency',
} as const;

/**
 * M24 extra "Modpack-Assistent": pick categories or describe the server, get a list of
 * mods that have a version for this loader and game version (dependencies added,
 * incompatible ones left out). Install only after the confirm dialog, backup first.
 * Without the AI module the curated blocks and keywords are used.
 */
export function GameModpackTab({ game }: { game: GameSummary }): ReactElement {
  const t = useT(gameShareDict);
  const qc = useQueryClient();
  const modules = useModules();
  const [cats, setCats] = useState<ModpackCategory[]>([]);
  const [text, setText] = useState('');
  const [useAi, setUseAi] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const plan = useMutation({
    mutationFn: () =>
      planModpack(game.id, {
        categories: cats,
        text: text.trim(),
        useAi: modules.ai && useAi,
      }),
  });
  const install = useMutation({
    mutationFn: (p: ModpackPlanResponse) =>
      installModpack(
        game.id,
        p.mods.map((m) => m.projectId),
      ),
    onSuccess: () => {
      setConfirming(false);
      void qc.invalidateQueries({ queryKey: modsKey(game.id) });
    },
  });
  const p = plan.data;
  const toggle = (c: ModpackCategory, on: boolean): void =>
    setCats((prev) => (on ? [...prev, c] : prev.filter((x) => x !== c)));

  return (
    <div className="hz-grid app-grid">
      <PackImportTile game={game} />
      <Tile title={t('modpack')} icon="gamepad" span={4}>
        <div className="app-stack" data-testid="modpack">
          <p className="app-text">{t('modpackIntro')}</p>
          <div className="app-modpack-cats" role="group" aria-label={t('categories')}>
            {MODPACK_CATEGORIES.map((c) => (
              <label key={c} className="app-check app-check-line">
                <input
                  type="checkbox"
                  checked={cats.includes(c)}
                  onChange={(e) => toggle(c, e.target.checked)}
                />
                <span>{MODPACK_CATEGORY_LABEL[c]}</span>
              </label>
            ))}
          </div>
          <Field
            label={t('describe')}
            placeholder={t('describePlaceholder')}
            value={text}
            maxLength={500}
            onChange={(e) => setText(e.target.value)}
          />
          {modules.ai ? (
            <label className="app-check app-check-line">
              <input type="checkbox" checked={useAi} onChange={(e) => setUseAi(e.target.checked)} />
              <span>{t('withAi')}</span>
            </label>
          ) : null}
          {plan.error ? <FormError title={aiErrorText(plan.error)} /> : null}
          <div className="app-actions">
            <Button
              disabled={plan.isPending || (cats.length === 0 && text.trim() === '')}
              onClick={() => plan.mutate()}
            >
              {plan.isPending ? t('searching') : t('makeList')}
            </Button>
          </div>
          {p ? (
            <>
              <p className="app-text" data-testid="modpack-summary">
                {planSummary(p)} · {p.ramText}
                {p.usedAi ? t('withAiSuffix') : ''}
              </p>
              {p.mods.length ? (
                <ul className="app-modpack-list" aria-label={t('modsAria')}>
                  {p.mods.map((m) => (
                    <li key={m.projectId} className="hz-row" data-testid="modpack-mod">
                      <div className="hz-row-main">
                        <span className="hz-row-name">{m.title}</span>
                        <span className="hz-row-sub">
                          {m.versionNumber} · {formatBytes(m.sizeBytes)}
                          {m.requiredBy ? t('neededBy', { name: m.requiredBy }) : ''}
                        </span>
                      </div>
                      <div className="hz-row-meta">
                        <Badge>{t(REASON_TEXT[m.reason])}</Badge>
                      </div>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="app-empty">{t('noMods')}</p>
              )}
              {p.excluded.length ? (
                <ul className="app-suggestion-evidence" aria-label={t('excluded')}>
                  {p.excluded.map((x) => (
                    <li key={`${x.title}-${x.reason}`}>
                      {x.title}: {x.reason}
                    </li>
                  ))}
                </ul>
              ) : null}
              {install.data ? (
                <Alert
                  tone={install.data.results.every((r) => r.ok) ? 'ok' : 'warn'}
                  title={t('installedAlert', { backup: install.data.backup ? t('yes') : t('no') })}
                />
              ) : null}
              {p.mods.length && !install.data ? (
                <div className="app-actions">
                  <Button variant="primary" onClick={() => setConfirming(true)}>
                    {t('installDots')}
                  </Button>
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      </Tile>
      {confirming && p ? (
        <Dialog
          open
          onClose={() => setConfirming(false)}
          title={t('installQ', { summary: planSummary(p) })}
        >
          <div className="hz-dialog-body app-stack">
            <p className="hz-dialog-text">
              {t('installText', { name: game.name, ram: p.ramText })}
            </p>
            {install.error ? <FormError title={errorText(install.error)} /> : null}
            <div className="hz-dialog-foot">
              <Button onClick={() => setConfirming(false)} data-autofocus="">
                {t('cancel')}
              </Button>
              <Button
                variant="primary"
                disabled={install.isPending}
                onClick={() => install.mutate(p)}
              >
                {install.isPending ? t('running') : t('install')}
              </Button>
            </div>
          </div>
        </Dialog>
      ) : null}
    </div>
  );
}
