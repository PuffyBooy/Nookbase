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

const TYPES = worldTypeSchema.options;

/**
 * M27 worlds: several worlds per game, one active. Switching stops the server,
 * makes a backup, sets the world and starts again. Deleting needs the typed name.
 */
export function GameWorldsTab({ game }: { game: GameSummary }): ReactElement {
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
      <Tile title="Welten" icon="globe" span={4} count={`${data.worlds.length}/${WORLDS_MAX}`}>
        {!data.supported ? (
          <p className="app-empty">Diese Vorlage kennt nur eine Welt.</p>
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
            <ul className="app-world-list" aria-label="Welten">
              {data.worlds.map((w) => (
                <li key={w.name} className="hz-row" data-testid="world">
                  <div className="hz-row-main">
                    <span className="hz-row-name">{w.label}</span>
                    <span className="hz-row-sub">
                      {[
                        w.name,
                        WORLD_TYPE_LABEL[w.type],
                        w.seed ? `Seed ${w.seed}` : null,
                        w.generated ? null : 'noch nicht gespielt',
                        `angelegt ${formatWhen(new Date(w.createdAt))}`,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  </div>
                  <div className="hz-row-meta app-actions">
                    {w.active ? (
                      <Badge tone="ok">aktiv</Badge>
                    ) : (
                      <Button size="sm" disabled={running} onClick={() => setActivating(w)}>
                        Aktivieren
                      </Button>
                    )}
                    <Button size="sm" variant="ghost" onClick={() => setRenaming(w)}>
                      Umbenennen
                    </Button>
                    {!w.active && w.name !== 'world' ? (
                      <Button size="sm" variant="ghost" onClick={() => setRemoving(w)}>
                        Löschen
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
          title={`${activating.label} aktivieren?`}
          action="Aktivieren"
          busy={activate.isPending}
          error={activate.error}
          onConfirm={() => activate.mutate(activating)}
          onClose={() => setActivating(null)}
        >
          {game.name} wird gestoppt, gesichert und mit dieser Welt neu gestartet. Wer gerade spielt,
          fliegt kurz raus.
        </ConfirmDialog>
      ) : null}
      {removing ? (
        <NameConfirmDialog
          title={`${removing.label} löschen?`}
          name={removing.name}
          label="Ordnername zur Bestätigung"
          action="Endgültig löschen"
          busy={remove.isPending}
          error={remove.error}
          onConfirm={() => remove.mutate(removing)}
          onClose={() => setRemoving(null)}
        >
          Der Ordner worlds/{removing.name} wird auf dem Server gelöscht. Ältere Backups bleiben.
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
        ? 'Nur Kleinbuchstaben, Ziffern und Bindestrich (1–32 Zeichen).'
        : taken.includes(folder)
          ? 'Name ist vergeben.'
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
    <Tile title="Neue Welt" icon="plus" span={4}>
      <form className="hz-form" onSubmit={submit} noValidate>
        <div className="app-form-row">
          <Field
            label="Bezeichnung"
            value={label}
            maxLength={40}
            placeholder="Insel am Meer"
            onChange={(e) => setLabel(e.target.value)}
            autoComplete="off"
          />
          <Field
            label="Ordnername"
            mono
            value={folder}
            maxLength={32}
            hint={`Ordner worlds/${folder || '<name>'}`}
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
            label="Seed"
            mono
            value={seed}
            maxLength={40}
            hint="Leer: zufällig"
            onChange={(e) => setSeed(e.target.value)}
            autoComplete="off"
          />
          <SelectField
            label="Welttyp"
            value={type}
            onChange={(e) => setType(worldTypeSchema.parse(e.target.value))}
            options={TYPES.map((t) => ({ value: t, label: WORLD_TYPE_LABEL[t] }))}
          />
        </div>
        {create.error ? <FormError title={errorText(create.error)} /> : null}
        <div className="hz-form-actions">
          <Button
            type="submit"
            disabled={create.isPending || !label.trim() || !folder || nameError !== null}
          >
            {create.isPending ? 'Wird angelegt …' : 'Welt anlegen'}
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
      title={`${world.label} umbenennen`}
      action="Speichern"
      busy={rename.isPending || !label.trim()}
      error={rename.error}
      onConfirm={() => rename.mutate()}
      onClose={onClose}
    >
      <Field
        label="Bezeichnung"
        value={label}
        maxLength={40}
        onChange={(e) => setLabel(e.target.value)}
        hint="Nur der angezeigte Name, der Ordner bleibt."
        autoComplete="off"
      />
    </ConfirmDialog>
  );
}
