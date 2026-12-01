import {
  WORLD_TYPE_LABEL,
  WORLDS_MAX,
  worldTypeSchema,
  type GameSummary,
  type World,
  type WorldListResponse,
  type WorldType,
} from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactElement } from 'react';
import { Alert, Badge, Button, Tile } from '@hz/ui';
import { ConfirmDialog } from '../../components/ConfirmDialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { NameConfirmDialog } from '../../components/NameConfirmDialog.js';
import { SelectField } from '../../components/SelectField.js';
import { errorText } from '../../lib/errors.js';
import { formatWhen } from '../../lib/format.js';
import {
  activateWorld,
  createWorld,
  deleteWorld,
  fetchWorlds,
  renameWorld,
  worldNameOf,
  worldsKey,
} from '../../lib/gamePlus.js';
import { useT } from '../../i18n/dict.js';
import { gameWorldDict } from './i18n.js';

const TYPES = worldTypeSchema.options;

/**
 * M27 worlds: several worlds per game, one active. Switching stops the server,
 * makes a backup, sets the world and starts again. Deleting needs the typed name.
 */
export function GameWorldsTab({ game }: { game: GameSummary }): ReactElement {
  const t = useT(gameWorldDict);
  const qc = useQueryClient();
  const worlds = useQuery({
    queryKey: worldsKey(game.id),
    queryFn: ({ signal }) => fetchWorlds(game.id, signal),
    refetchInterval: (q) => (q.state.data?.job?.state === 'running' ? 2_000 : false),
  });
  const put = (data: WorldListResponse): void => {
    qc.setQueryData(worldsKey(game.id), data);
  };
  const [activating, setActivating] = useState<World | null>(null);
  const [removing, setRemoving] = useState<World | null>(null);
  const [renaming, setRenaming] = useState<World | null>(null);

  const activate = useMutation({
    mutationFn: (w: World) => activateWorld(game.id, w.name),
    onSuccess: (data) => {
      put(data);
      setActivating(null);
    },
  });
  const remove = useMutation({
    mutationFn: (w: World) => deleteWorld(game.id, w.name),
    onSuccess: (data) => {
      put(data);
      setRemoving(null);
    },
  });

  if (worlds.isError && !worlds.data) return <FormError title={errorText(worlds.error)} />;
  const data = worlds.data;
  if (!data) return <div className="hz-grid app-grid" />;
  const running = data.job?.state === 'running';

  return (
    <div className="hz-grid app-grid">
      <Tile title={t('worlds')} icon="globe" span={4} count={`${data.worlds.length}/${WORLDS_MAX}`}>
        {!data.supported ? (
          <p className="app-empty">{t('oneWorld')}</p>
        ) : (
          <div className="app-stack" data-testid="worlds">
            {data.job ? (
              <Alert
                tone={
                  data.job.state === 'failed' ? 'crit' : data.job.state === 'ok' ? 'ok' : 'info'
                }
                title={data.job.step}
              />
            ) : null}
            <ul className="app-world-list" aria-label={t('worlds')}>
              {data.worlds.map((w) => (
                <li key={w.name} className="hz-row" data-testid="world">
                  <div className="hz-row-main">
                    <span className="hz-row-name">{w.label}</span>
                    <span className="hz-row-sub">
                      {[
                        w.name,
                        WORLD_TYPE_LABEL[w.type],
                        w.seed ? t('seed', { seed: w.seed }) : null,
                        w.generated ? null : t('notPlayed'),
                        t('createdAt', { when: formatWhen(new Date(w.createdAt)) }),
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  </div>
                  <div className="hz-row-meta app-actions">
                    {w.active ? (
                      <Badge tone="ok">{t('active')}</Badge>
                    ) : (
                      <Button size="sm" disabled={running} onClick={() => setActivating(w)}>
                        {t('activate')}
                      </Button>
                    )}
                    <Button size="sm" variant="ghost" onClick={() => setRenaming(w)}>
                      {t('rename')}
                    </Button>
                    {!w.active && w.name !== 'world' ? (
                      <Button size="sm" variant="ghost" onClick={() => setRemoving(w)}>
                        {t('delete')}
                      </Button>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          </div>
        )}
      </Tile>
      {data.supported && data.worlds.length < WORLDS_MAX ? (
        <NewWorldTile game={game} taken={data.worlds.map((w) => w.name)} onDone={put} />
      ) : null}

      {activating ? (
        <ConfirmDialog
          title={t('activateQ', { label: activating.label })}
          action={t('activate')}
          busy={activate.isPending}
          error={activate.error}
          onConfirm={() => activate.mutate(activating)}
          onClose={() => setActivating(null)}
        >
          {t('activateText', { name: game.name })}
        </ConfirmDialog>
      ) : null}
      {removing ? (
        <NameConfirmDialog
          title={t('deleteQ', { label: removing.label })}
          name={removing.name}
          label={t('folderConfirm')}
          action={t('deleteForever')}
          busy={remove.isPending}
          error={remove.error}
          onConfirm={() => remove.mutate(removing)}
          onClose={() => setRemoving(null)}
        >
          {t('deleteText', { name: removing.name })}
        </NameConfirmDialog>
      ) : null}
      {renaming ? (
        <RenameDialog game={game} world={renaming} onDone={put} onClose={() => setRenaming(null)} />
      ) : null}
    </div>
  );
}

function NewWorldTile({
  game,
  taken,
  onDone,
}: {
  game: GameSummary;
  taken: readonly string[];
  onDone: (data: WorldListResponse) => void;
}): ReactElement {
  const t = useT(gameWorldDict);
  const [label, setLabel] = useState('');
  const [name, setName] = useState('');
  const [nameTouched, setNameTouched] = useState(false);
  const [seed, setSeed] = useState('');
  const [type, setType] = useState<WorldType>('normal');
  const folder = nameTouched ? name : worldNameOf(label);
  const nameError =
    folder === ''
      ? null
      : !/^[a-z0-9][a-z0-9-]{0,31}$/.test(folder)
        ? t('folderRule')
        : taken.includes(folder)
          ? t('nameTaken')
          : null;
  const create = useMutation({
    mutationFn: () => createWorld(game.id, { name: folder, label: label.trim(), seed, type }),
    onSuccess: (data) => {
      onDone(data);
      setLabel('');
      setName('');
      setNameTouched(false);
      setSeed('');
      setType('normal');
    },
  });
  function submit(e: FormEvent): void {
    e.preventDefault();
    if (!label.trim() || !folder || nameError) return;
    create.mutate();
  }
  return (
    <Tile title={t('newWorld')} icon="plus" span={4}>
      <form className="hz-form" onSubmit={submit} noValidate>
        <div className="app-form-row">
          <Field
            label={t('label')}
            value={label}
            maxLength={40}
            placeholder={t('labelPlaceholder')}
            onChange={(e) => setLabel(e.target.value)}
            autoComplete="off"
          />
          <Field
            label={t('folderName')}
            mono
            value={folder}
            maxLength={32}
            hint={t('folderHint', { name: folder || '<name>' })}
            error={nameError}
            onChange={(e) => {
              setNameTouched(true);
              setName(e.target.value);
            }}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
          />
        </div>
        <div className="app-form-row">
          <Field
            label={t('seedLabel')}
            mono
            value={seed}
            maxLength={40}
            hint={t('seedHint')}
            onChange={(e) => setSeed(e.target.value)}
            autoComplete="off"
          />
          <SelectField
            label={t('worldType')}
            value={type}
            onChange={(e) => setType(worldTypeSchema.parse(e.target.value))}
            options={TYPES.map((x) => ({ value: x, label: WORLD_TYPE_LABEL[x] }))}
          />
        </div>
        {create.error ? <FormError title={errorText(create.error)} /> : null}
        <div className="hz-form-actions">
          <Button
            type="submit"
            disabled={create.isPending || !label.trim() || !folder || nameError !== null}
          >
            {create.isPending ? t('creating') : t('createWorld')}
          </Button>
        </div>
      </form>
    </Tile>
  );
}

function RenameDialog({
  game,
  world,
  onDone,
  onClose,
}: {
  game: GameSummary;
  world: World;
  onDone: (data: WorldListResponse) => void;
  onClose: () => void;
}): ReactElement {
  const t = useT(gameWorldDict);
  const [label, setLabel] = useState(world.label);
  const rename = useMutation({
    mutationFn: () => renameWorld(game.id, world.name, label.trim()),
    onSuccess: (data) => {
      onDone(data);
      onClose();
    },
  });
  return (
    <ConfirmDialog
      title={t('renameTitle', { label: world.label })}
      action={t('save')}
      busy={rename.isPending || !label.trim()}
      error={rename.error}
      onConfirm={() => rename.mutate()}
      onClose={onClose}
    >
      <Field
        label={t('label')}
        value={label}
        maxLength={40}
        onChange={(e) => setLabel(e.target.value)}
        hint={t('renameHint')}
        autoComplete="off"
      />
    </ConfirmDialog>
  );
}
