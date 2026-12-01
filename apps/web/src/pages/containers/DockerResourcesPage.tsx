import type { DockerImage, DockerNetwork, DockerVolume, ServerSummary } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent, type ReactElement, type ReactNode } from 'react';
import { Alert, Badge, Button, StatusDot, Tile } from '@hz/ui';
import { ConfirmDialog } from '../../components/ConfirmDialog.js';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { NameConfirmDialog } from '../../components/NameConfirmDialog.js';
import { SelectField } from '../../components/SelectField.js';
import { useServerFilter, useServers } from '../../lib/data.js';
import {
  dockerErrorText,
  dockerImagesKey,
  dockerNetworksKey,
  dockerVolumesKey,
  fetchImages,
  fetchNetworks,
  fetchVolumes,
  imageName,
  imageRemoveBlocked,
  networkRemoveBlocked,
  pickDockerServer,
  pullImage,
  pullRefError,
  removeImage,
  removeNetwork,
  removeVolume,
  sortByName,
  sortImages,
  volumeRemoveBlocked,
} from '../../lib/docker.js';
import { formatAgo, formatBytes, formatTime, plural } from '../../lib/format.js';
import { useNow } from '../../lib/useNow.js';
import { NoServers } from '../servers/ServerListTile.js';
import { ContainersNav } from './ContainersNav.js';
import { tr, useT } from '../../i18n/dict.js';
import { dockerResDict } from './i18n.js';

/** /containers/docker (SPEC 6.1b): images, volumes and networks of one server. */
export function DockerResourcesPage(): ReactElement | null {
  const t = useT(dockerResDict);
  const servers = useServers();
  const [filter, setFilter] = useServerFilter();
  if (!servers.data) return null;
  if (servers.data.length === 0) return <NoServers />;
  const serverId = pickDockerServer(servers.data, filter);
  const server = servers.data.find((s) => s.id === serverId);
  if (!server) return null;
  return (
    <div className="hz-grid app-grid">
      <div className="hz-span-4">
        <ContainersNav />
        <div className="app-docker-pick">
          <SelectField
            label={t('server')}
            value={server.id}
            onChange={(e) => setFilter(e.target.value)}
            options={sortByName(servers.data).map((s) => ({
              value: s.id,
              label: s.connected ? s.name : t('offlineSuffix', { name: s.name }),
            }))}
          />
        </div>
      </div>
      {server.connected ? null : (
        <div className="hz-span-4">
          <Alert tone="warn" title={t('agentOffline', { name: server.name })}>
            {t('offlineText')}
          </Alert>
        </div>
      )}
      <ImagesTile server={server} />
      <VolumesTile server={server} />
      <NetworksTile server={server} />
    </div>
  );
}

interface ServerProp {
  server: ServerSummary;
}

function Loading({ label }: { label: string }): ReactElement {
  return (
    <p className="app-empty app-pad" aria-live="polite">
      <StatusDot status="busy" label={label} />
    </p>
  );
}

function ListError({ err }: { err: unknown }): ReactElement {
  return (
    <div className="app-pad">
      <FormError title={dockerErrorText(err)} />
    </div>
  );
}

function stand(updatedAt: number): ReactNode {
  return updatedAt ? (
    <span className="app-foot-text">
      {tr(dockerResDict)('asOf', { time: formatTime(new Date(updatedAt)) })}
    </span>
  ) : null;
}

// ---------------------------------------------------------------------------
// Images

function ImagesTile({ server }: ServerProp): ReactElement {
  const t = useT(dockerResDict);
  const q = useQuery({
    queryKey: dockerImagesKey(server.id),
    queryFn: ({ signal }) => fetchImages(server.id, signal),
    enabled: server.connected,
    retry: false,
  });
  const [remove, setRemove] = useState<DockerImage | null>(null);
  const list = q.data ? sortImages(q.data) : [];
  const total = list.reduce((s, i) => s + i.sizeBytes, 0);
  return (
    <Tile
      title={t('images')}
      icon="cloud"
      count={q.data ? `${list.length} · ${formatBytes(total)}` : undefined}
      span={4}
      flush
      footer={stand(q.dataUpdatedAt)}
    >
      <PullForm server={server} />
      {q.isLoading ? <Loading label={t('loadImages')} /> : null}
      {q.error ? <ListError err={q.error} /> : null}
      {q.data && !list.length ? <p className="app-empty app-pad">{t('noImages')}</p> : null}
      {list.length ? (
        <ul className="app-rows" aria-label={t('imagesOn', { server: server.name })}>
          {list.map((i) => (
            <ImageRow key={i.id} i={i} offline={!server.connected} onRemove={() => setRemove(i)} />
          ))}
        </ul>
      ) : null}
      {remove ? (
        <RemoveImageDialog server={server} image={remove} onClose={() => setRemove(null)} />
      ) : null}
    </Tile>
  );
}

export function ImageRow({
  i,
  offline,
  onRemove,
}: {
  i: DockerImage;
  offline: boolean;
  onRemove: () => void;
}): ReactElement {
  const t = useT(dockerResDict);
  const now = useNow(60_000);
  const blocked = imageRemoveBlocked(i);
  const name = imageName(i);
  const users = i.containers
    ? t('usedBy', { n: plural(i.containers, t('containerOne'), t('containerMany')) })
    : t('unused');
  return (
    <li className="hz-row" data-testid="docker-image">
      <div className="hz-row-main">
        <span className="hz-row-name">
          <span className="hz-mono app-break">{name}</span>
          {i.dangling ? <Badge tone="warn">{t('noTag')}</Badge> : null}
          {i.protected ? <Badge icon="lock">{t('protected')}</Badge> : null}
        </span>
        <span className="hz-row-sub">
          {i.tags.length > 1 ? `${i.tags.slice(1).join(', ')} · ` : ''}
          {t('createdLine', { ago: formatAgo(new Date(i.createdAt), now), users })}
        </span>
      </div>
      <span className="hz-row-meta">{formatBytes(i.sizeBytes)}</span>
      <div className="hz-row-actions">
        <Button
          size="sm"
          variant="ghost"
          aria-label={t('removeImage', { name })}
          title={blocked ? t('notPossible', { reason: blocked }) : undefined}
          disabled={offline || blocked !== null}
          onClick={onRemove}
        >
          {t('remove')}
        </Button>
      </div>
    </li>
  );
}

function PullForm({ server }: ServerProp): ReactElement {
  const t = useT(dockerResDict);
  const qc = useQueryClient();
  const [ref, setRef] = useState('');
  const [touched, setTouched] = useState(false);
  const pull = useMutation({
    mutationFn: (r: string) => pullImage(server.id, r),
    onSuccess: () => {
      setRef('');
      setTouched(false);
      void qc.invalidateQueries({ queryKey: dockerImagesKey(server.id) });
    },
  });
  const invalid = pullRefError(ref);

  function submit(e: FormEvent): void {
    e.preventDefault();
    setTouched(true);
    if (invalid || pull.isPending) return;
    pull.mutate(ref.trim());
  }

  return (
    <form className="app-pad app-docker-pull" onSubmit={submit} noValidate>
      <Field
        label={t('pull')}
        mono
        value={ref}
        onChange={(e) => {
          setRef(e.target.value);
          pull.reset();
        }}
        placeholder="nginx:1.27"
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        disabled={!server.connected || pull.isPending}
        error={touched ? invalid : null}
        hint={t('pullHint')}
      />
      <Button
        type="submit"
        variant="primary"
        icon="cloud"
        disabled={!server.connected || pull.isPending}
      >
        {pull.isPending ? t('pulling') : t('pullButton')}
      </Button>
      <div className="app-docker-pull-state" aria-live="polite">
        {pull.isSuccess ? (
          <StatusDot
            status="ok"
            label={t('pulled', { name: pull.data.tags[0] ?? t('image') })}
            pulse={false}
          />
        ) : null}
        {pull.error ? <FormError title={dockerErrorText(pull.error)} /> : null}
      </div>
    </form>
  );
}

function RemoveImageDialog({
  server,
  image,
  onClose,
}: ServerProp & { image: DockerImage; onClose: () => void }): ReactElement {
  const t = useT(dockerResDict);
  const qc = useQueryClient();
  const run = useMutation({
    mutationFn: () => removeImage(server.id, image.id),
    onSuccess: () => {
      qc.setQueryData<DockerImage[]>(dockerImagesKey(server.id), (old) =>
        old ? old.filter((x) => x.id !== image.id) : old,
      );
      onClose();
    },
  });
  return (
    <ConfirmDialog
      title={t('removeImageTitle', { name: imageName(image) })}
      action={t('remove')}
      busy={run.isPending}
      error={run.error}
      errorTextOf={dockerErrorText}
      onConfirm={() => run.mutate()}
      onClose={onClose}
    >
      {t('removeImageText', { size: formatBytes(image.sizeBytes), server: server.name })}
    </ConfirmDialog>
  );
}

// ---------------------------------------------------------------------------
// Volumes

function VolumesTile({ server }: ServerProp): ReactElement {
  const t = useT(dockerResDict);
  const q = useQuery({
    queryKey: dockerVolumesKey(server.id),
    queryFn: ({ signal }) => fetchVolumes(server.id, signal),
    enabled: server.connected,
    retry: false,
  });
  const [remove, setRemove] = useState<DockerVolume | null>(null);
  const list = q.data ? sortByName(q.data) : [];
  const total = list.reduce((s, v) => s + (v.sizeBytes ?? 0), 0);
  return (
    <Tile
      title={t('volumes')}
      icon="lock"
      count={q.data ? `${list.length} · ${formatBytes(total)}` : undefined}
      span={2}
      flush
      footer={stand(q.dataUpdatedAt)}
    >
      {q.isLoading ? <Loading label={t('loadVolumes')} /> : null}
      {q.error ? <ListError err={q.error} /> : null}
      {q.data && !list.length ? <p className="app-empty app-pad">{t('noVolumes')}</p> : null}
      {list.length ? (
        <ul className="app-rows" aria-label={t('volumesOn', { server: server.name })}>
          {list.map((v) => (
            <VolumeRow
              key={v.name}
              v={v}
              offline={!server.connected}
              onRemove={() => setRemove(v)}
            />
          ))}
        </ul>
      ) : null}
      {remove ? (
        <RemoveVolumeDialog server={server} volume={remove} onClose={() => setRemove(null)} />
      ) : null}
    </Tile>
  );
}

export function VolumeRow({
  v,
  offline,
  onRemove,
}: {
  v: DockerVolume;
  offline: boolean;
  onRemove: () => void;
}): ReactElement {
  const t = useT(dockerResDict);
  const blocked = volumeRemoveBlocked(v);
  const users = v.containers.length ? v.containers.join(', ') : t('unused');
  return (
    <li className="hz-row" data-testid="docker-volume">
      <div className="hz-row-main">
        <span className="hz-row-name">
          <span className="hz-mono app-break">{v.name}</span>
          {v.protected ? <Badge icon="lock">{t('protected')}</Badge> : null}
        </span>
        <span className="hz-row-sub">
          {v.composeProject ? `compose · ${v.composeProject} · ` : ''}
          {users}
        </span>
      </div>
      <span className="hz-row-meta">{v.sizeBytes == null ? '—' : formatBytes(v.sizeBytes)}</span>
      <div className="hz-row-actions">
        <Button
          size="sm"
          variant="ghost"
          aria-label={t('removeVolume', { name: v.name })}
          title={blocked ? t('notPossible', { reason: blocked }) : undefined}
          disabled={offline || blocked !== null}
          onClick={onRemove}
        >
          {t('remove')}
        </Button>
      </div>
    </li>
  );
}

function RemoveVolumeDialog({
  server,
  volume,
  onClose,
}: ServerProp & { volume: DockerVolume; onClose: () => void }): ReactElement {
  const t = useT(dockerResDict);
  const qc = useQueryClient();
  const run = useMutation({
    mutationFn: () => removeVolume(server.id, volume.name),
    onSuccess: () => {
      qc.setQueryData<DockerVolume[]>(dockerVolumesKey(server.id), (old) =>
        old ? old.filter((x) => x.name !== volume.name) : old,
      );
    },
  });
  return (
    <NameConfirmDialog
      title={t('removeVolumeTitle', { name: volume.name })}
      name={volume.name}
      label={t('volumeName')}
      action={t('remove')}
      busy={run.isPending}
      error={run.error}
      errorTextOf={dockerErrorText}
      done={run.isSuccess ? t('volumeRemoved', { name: volume.name }) : null}
      onConfirm={() => run.mutate()}
      onClose={onClose}
    >
      {t('removeVolumeText', {
        name: volume.name,
        server: server.name,
        size: volume.sizeBytes == null ? '' : ` (${formatBytes(volume.sizeBytes)})`,
      })}
    </NameConfirmDialog>
  );
}

// ---------------------------------------------------------------------------
// Networks

function NetworksTile({ server }: ServerProp): ReactElement {
  const t = useT(dockerResDict);
  const q = useQuery({
    queryKey: dockerNetworksKey(server.id),
    queryFn: ({ signal }) => fetchNetworks(server.id, signal),
    enabled: server.connected,
    retry: false,
  });
  const [remove, setRemove] = useState<DockerNetwork | null>(null);
  const list = q.data ? sortByName(q.data) : [];
  return (
    <Tile
      title={t('networks')}
      icon="wifi"
      count={q.data ? list.length : undefined}
      span={2}
      flush
      footer={stand(q.dataUpdatedAt)}
    >
      {q.isLoading ? <Loading label={t('loadNetworks')} /> : null}
      {q.error ? <ListError err={q.error} /> : null}
      {list.length ? (
        <ul className="app-rows" aria-label={t('networksOn', { server: server.name })}>
          {list.map((n) => (
            <NetworkRow
              key={n.id}
              n={n}
              offline={!server.connected}
              onRemove={() => setRemove(n)}
            />
          ))}
        </ul>
      ) : null}
      {remove ? (
        <RemoveNetworkDialog server={server} network={remove} onClose={() => setRemove(null)} />
      ) : null}
    </Tile>
  );
}

export function NetworkRow({
  n,
  offline,
  onRemove,
}: {
  n: DockerNetwork;
  offline: boolean;
  onRemove: () => void;
}): ReactElement {
  const t = useT(dockerResDict);
  const blocked = networkRemoveBlocked(n);
  const users = n.containers.length ? n.containers.join(', ') : t('noContainers');
  return (
    <li className="hz-row" data-testid="docker-network">
      <div className="hz-row-main">
        <span className="hz-row-name">
          <span className="hz-mono app-break">{n.name}</span>
          {n.builtin ? <Badge>{t('builtin')}</Badge> : null}
          {n.protected ? <Badge icon="lock">{t('protected')}</Badge> : null}
          {n.internal ? <Badge tone="info">{t('internal')}</Badge> : null}
        </span>
        <span className="hz-row-sub">
          {n.driver} · {n.scope} · {users}
        </span>
      </div>
      <div className="hz-row-actions">
        <Button
          size="sm"
          variant="ghost"
          aria-label={t('removeNetwork', { name: n.name })}
          title={blocked ? t('notPossible', { reason: blocked }) : undefined}
          disabled={offline || blocked !== null}
          onClick={onRemove}
        >
          {t('remove')}
        </Button>
      </div>
    </li>
  );
}

function RemoveNetworkDialog({
  server,
  network,
  onClose,
}: ServerProp & { network: DockerNetwork; onClose: () => void }): ReactElement {
  const t = useT(dockerResDict);
  const qc = useQueryClient();
  const run = useMutation({
    mutationFn: () => removeNetwork(server.id, network.id),
    onSuccess: () => {
      qc.setQueryData<DockerNetwork[]>(dockerNetworksKey(server.id), (old) =>
        old ? old.filter((x) => x.id !== network.id) : old,
      );
      onClose();
    },
  });
  return (
    <ConfirmDialog
      title={t('removeNetworkTitle', { name: network.name })}
      action={t('remove')}
      busy={run.isPending}
      error={run.error}
      errorTextOf={dockerErrorText}
      onConfirm={() => run.mutate()}
      onClose={onClose}
    >
      {t('removeNetworkText', {
        name: network.name,
        driver: network.driver,
        server: server.name,
      })}
    </ConfirmDialog>
  );
}
