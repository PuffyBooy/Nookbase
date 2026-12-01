import type { Ingress, ServerSummary } from '@hz/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactElement } from 'react';
import { Button, StatusDot, Tile, Toggle } from '@hz/ui';
import { Field } from '../../components/Field.js';
import { FormError } from '../../components/FormError.js';
import { SelectField } from '../../components/SelectField.js';
import { isApiError } from '../../lib/api.js';
import { errorText } from '../../lib/errors.js';
import {
  APPROVAL_OPTIONS,
  mustConfirm,
  CREATE_STATE,
  createRequestSub,
  decideCreateRequest,
  fetchCreateRequests,
  friendCreateRequestsKey,
  friendsKey,
  SERVER_COUNT_OPTIONS,
  type AdminFriendCreateRequest,
  type QuotaDraft,
  type QuotaErrors,
} from '../../lib/friends.js';
import type { TemplateInfo } from '../../lib/games.js';
import { useT } from '../../i18n/dict.js';
import { gameFriendCreateDict } from './i18n.js';

const shownError = (err: unknown): string | null =>
  !err || isApiError(err, 'step_up_required') ? null : errorText(err);

/** Adds or removes one id, keeping the order in which the admin ticked them. */
export function toggleId(list: readonly string[], id: string, on: boolean): string[] {
  const rest = list.filter((x) => x !== id);
  return on ? [...rest, id] : rest;
}

/**
 * M26b "Darf Server erstellen": toggle plus the quota (servers, RAM, games, target
 * servers in order of preference, approval). The PIN rule is shown by the caller.
 */
export function CreateQuotaFields({
  canCreate,
  quota,
  errors,
  templates,
  servers,
  ingresses = [],
  fritzbox = false,
  disabledHint,
  onToggle,
  onQuota,
}: {
  canCreate: boolean;
  quota: QuotaDraft;
  errors: QuotaErrors;
  templates: readonly TemplateInfo[];
  servers: readonly ServerSummary[];
  /** M15 ingresses; only enabled ones are offered. */
  ingresses?: readonly Ingress[] | undefined;
  /** Module fritzbox on: offer opening the ports on the router. */
  fritzbox?: boolean | undefined;
  /** Shown instead of the normal hint when the right cannot be switched on here. */
  disabledHint?: string | undefined;
  onToggle: (on: boolean) => void;
  onQuota: (q: QuotaDraft) => void;
}): ReactElement {
  const set = <K extends keyof QuotaDraft>(key: K, value: QuotaDraft[K]): void =>
    onQuota({ ...quota, [key]: value });
  const confirmOnly = mustConfirm(quota, fritzbox);
  const fc = useT(gameFriendCreateDict);
  return (
    <div className="app-stack">
      <Toggle
        label={fc('mayCreateToggle')}
        hint={disabledHint ?? fc('mayCreateHint')}
        checked={canCreate}
        disabled={disabledHint !== undefined && !canCreate}
        onChange={onToggle}
      />
      {canCreate ? (
        <fieldset className="app-fieldset" data-testid="friend-quota">
          <legend className="hz-label">{fc('quota')}</legend>
          <div className="app-form-row">
            <SelectField
              label={fc('maxServers')}
              value={quota.maxServers}
              onChange={(e) => set('maxServers', e.target.value)}
              options={SERVER_COUNT_OPTIONS}
            />
            <Field
              label={fc('ramTotal')}
              mono
              inputMode="numeric"
              autoComplete="off"
              maxLength={2}
              value={quota.maxRamGb}
              onChange={(e) => set('maxRamGb', e.target.value.replace(/\s/g, ''))}
              hint={fc('ramTotalHint')}
              error={errors.maxRamGb}
            />
          </div>
          <div className="app-stack" role="group" aria-labelledby="friend-quota-games">
            <span className="hz-label" id="friend-quota-games">
              {fc('allowedGames')}
            </span>
            {templates.length === 0 ? <p className="app-text">{fc('loadingGames')}</p> : null}
            {templates.map((t) => (
              <label key={t.id} className="app-check app-check-line">
                <input
                  type="checkbox"
                  checked={quota.templateIds.includes(t.id)}
                  onChange={(e) =>
                    set('templateIds', toggleId(quota.templateIds, t.id, e.target.checked))
                  }
                />
                <span>{t.name}</span>
              </label>
            ))}
            {errors.templateIds ? (
              <span className="hz-field-error" role="alert">
                {errors.templateIds}
              </span>
            ) : null}
          </div>
          <div className="app-stack" role="group" aria-labelledby="friend-quota-servers">
            <span className="hz-label" id="friend-quota-servers">
              {fc('allowedServers')}
            </span>
            <span className="hz-field-hint">{fc('serverOrder')}</span>
            {servers.map((s) => {
              const pos = quota.serverIds.indexOf(s.id);
              return (
                <label key={s.id} className="app-check app-check-line">
                  <input
                    type="checkbox"
                    checked={pos >= 0}
                    onChange={(e) =>
                      set('serverIds', toggleId(quota.serverIds, s.id, e.target.checked))
                    }
                  />
                  <span>
                    {s.name}
                    {pos >= 0 ? fc('choice', { n: pos + 1 }) : ''}
                  </span>
                </label>
              );
            })}
            {errors.serverIds ? (
              <span className="hz-field-error" role="alert">
                {errors.serverIds}
              </span>
            ) : null}
          </div>
          <ConnectFields
            quota={quota}
            errors={errors}
            ingresses={ingresses}
            fritzbox={fritzbox}
            onQuota={onQuota}
          />
          <SelectField
            label={fc('approval')}
            value={confirmOnly ? 'confirm' : quota.approval}
            onChange={(e) => set('approval', e.target.value as QuotaDraft['approval'])}
            options={APPROVAL_OPTIONS.map((o) => ({
              value: o.value,
              label: o.label,
              disabled: confirmOnly && o.value === 'auto',
            }))}
            hint={confirmOnly ? fc('confirmOnly') : fc('confirmHint')}
          />
        </fieldset>
      ) : null}
    </div>
  );
}

/** M26c "So verbinden sich Spieler": an M15 ingress, or an address plus optional port forward. */
export function ConnectFields({
  quota,
  errors,
  ingresses,
  fritzbox,
  onQuota,
}: {
  quota: QuotaDraft;
  errors: QuotaErrors;
  ingresses: readonly Ingress[];
  fritzbox: boolean;
  onQuota: (q: QuotaDraft) => void;
}): ReactElement {
  const fc = useT(gameFriendCreateDict);
  const hasAddress = quota.address.trim() !== '';
  const usable = ingresses.filter((i) => i.enabled || i.serverId === quota.ingressServerId);
  const options = [
    { value: '', label: fc('noIngress') },
    ...usable.map((i) => ({
      value: i.serverId,
      label: fc('ingressOption', {
        name: i.serverName,
        ip: i.publicIp ? ` · ${i.publicIp}` : '',
        from: i.portFrom,
        to: i.portTo,
      }),
    })),
  ];
  return (
    <div className="app-stack" role="group" aria-labelledby="friend-quota-connect">
      <span className="hz-label" id="friend-quota-connect">
        {fc('howConnect')}
      </span>
      {usable.length ? (
        <SelectField
          label={fc('ingress')}
          value={quota.ingressServerId}
          onChange={(e) => onQuota({ ...quota, ingressServerId: e.target.value })}
          options={options}
          hint={fc('ingressHint')}
        />
      ) : null}
      {quota.ingressServerId ? null : (
        <>
          <Field
            label={fc('addrOptional')}
            mono
            autoComplete="off"
            spellCheck={false}
            maxLength={253}
            placeholder={fc('addrPh')}
            value={quota.address}
            onChange={(e) => onQuota({ ...quota, address: e.target.value.replace(/\s/g, '') })}
            hint={fc('addrHint')}
            error={errors.address}
          />
          {fritzbox ? (
            <label className="app-check app-check-line">
              <input
                type="checkbox"
                checked={quota.portForward && hasAddress}
                disabled={!hasAddress}
                aria-describedby={hasAddress ? undefined : 'friend-quota-pf-hint'}
                onChange={(e) => onQuota({ ...quota, portForward: e.target.checked })}
              />
              <span>{fc('openPorts')}</span>
            </label>
          ) : null}
          {fritzbox && !hasAddress ? (
            <span className="hz-field-hint" id="friend-quota-pf-hint">
              {fc('pfNeedsAddr')}
            </span>
          ) : null}
        </>
      )}
    </div>
  );
}

/** M26b: friends' requests for an own game server. Pending first; approve and reject are step-up. */
export function CreateRequestsTile(): ReactElement | null {
  const fc = useT(gameFriendCreateDict);
  const requests = useQuery({
    queryKey: friendCreateRequestsKey,
    queryFn: ({ signal }) => fetchCreateRequests(signal),
    refetchInterval: 30_000,
  });
  const list = requests.data ?? [];
  const pending = list.filter((r) => r.state === 'pending').length;
  if (requests.isSuccess && list.length === 0) return null;
  return (
    <Tile title={fc('requestsTitle')} icon="gamepad" span={4} count={pending || undefined}>
      {requests.isError && !requests.data ? <FormError title={errorText(requests.error)} /> : null}
      {requests.isPending ? <p className="app-empty">{fc('loadingRequests')}</p> : null}
      {list.length ? (
        <div className="app-rows">
          {list.map((r) => (
            <CreateRequestRow key={r.id} request={r} />
          ))}
        </div>
      ) : null}
    </Tile>
  );
}

function CreateRequestRow({ request: r }: { request: AdminFriendCreateRequest }): ReactElement {
  const fc = useT(gameFriendCreateDict);
  const qc = useQueryClient();
  const [error, setError] = useState<unknown>(null);
  const decide = useMutation({
    mutationFn: (d: 'approve' | 'reject') => decideCreateRequest(r.id, d),
    onMutate: () => setError(null),
    onError: setError,
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: friendCreateRequestsKey });
      void qc.invalidateQueries({ queryKey: friendsKey });
    },
  });
  const st = CREATE_STATE[r.state];
  const err = shownError(error);
  return (
    <div className="hz-row" data-testid="create-request">
      <div className="hz-row-main">
        <span className="hz-row-name">{r.name}</span>
        <span className="hz-row-sub">{createRequestSub(r)}</span>
        {r.reason ? <span className="hz-row-sub">{r.reason}</span> : null}
        {err ? (
          <span className="hz-field-error" role="alert">
            {err}
          </span>
        ) : null}
      </div>
      <div className="hz-row-meta">
        <StatusDot status={st.status} label={st.tag} />
      </div>
      {r.state === 'pending' ? (
        <div className="hz-row-actions">
          <Button
            size="sm"
            variant="ghost"
            aria-label={fc('rejectLabel', { name: r.name, friend: r.friendName })}
            disabled={decide.isPending}
            onClick={() => decide.mutate('reject')}
          >
            {fc('reject')}
          </Button>
          <Button
            size="sm"
            aria-label={fc('acceptLabel', { name: r.name, friend: r.friendName })}
            disabled={decide.isPending}
            onClick={() => decide.mutate('approve')}
          >
            {decide.isPending && decide.variables === 'approve' ? fc('creating') : fc('accept')}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
