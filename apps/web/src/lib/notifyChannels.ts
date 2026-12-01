import {
  discordWebhookSchema,
  integrationUrlSchema,
  notifyChannelSchema,
  notifyChannelsResponseSchema,
  ntfyTokenSchema,
  ntfyTopicSchema,
  okResponseSchema,
  telegramBotTokenSchema,
  telegramChatIdSchema,
  type NotifyChannel,
  type NotifyChannelId,
  type NotifyChannelUpdateRequest,
} from '@hz/shared';
import type { Status } from '@hz/ui';
import { api, isApiError } from './api.js';
import { tr } from '../i18n/dict.js';
import { settingsNotifyDict } from '../pages/settings/i18n-notify.js';
import { errorText } from './errors.js';

/**
 * Meldungskanäle (SPEC 16): Discord, Telegram, ntfy. Core feature, no module.
 * Secrets are write-only; changing them needs step-up (api() asks and retries).
 */

export const notifyChannelsKey = ['notify', 'channels'] as const;

export async function fetchNotifyChannels(signal?: AbortSignal): Promise<NotifyChannel[]> {
  const r = await api('/api/notify/channels', { schema: notifyChannelsResponseSchema, signal });
  return r.channels;
}

export function saveNotifyChannel(
  id: NotifyChannelId,
  body: NotifyChannelUpdateRequest,
): Promise<NotifyChannel> {
  return api(`/api/notify/channels/${id}`, { method: 'PUT', body, schema: notifyChannelSchema });
}

export async function deleteNotifyChannel(id: NotifyChannelId): Promise<void> {
  await api(`/api/notify/channels/${id}`, { method: 'DELETE', schema: okResponseSchema });
}

export async function testNotifyChannel(id: NotifyChannelId): Promise<void> {
  await api(`/api/notify/channels/${id}/test`, { method: 'POST', schema: okResponseSchema });
}

export const CHANNEL_LABEL: Record<NotifyChannelId, string> = {
  discord: 'Discord',
  telegram: 'Telegram',
  ntfy: 'ntfy',
};

const nt = tr(settingsNotifyDict);

function levelOption<V extends string>(value: V, key: 'levelInfo' | 'levelWarn' | 'levelCrit') {
  return {
    value,
    get label(): string {
      return nt(key);
    },
  } as const;
}

export const MIN_LEVEL_OPTIONS = [
  levelOption('info', 'levelInfo'),
  levelOption('warn', 'levelWarn'),
  levelOption('crit', 'levelCrit'),
] as const;

export const NTFY_DEFAULT_SERVER = 'https://ntfy.sh';

export function channelStatus(c: NotifyChannel): Status {
  if (!c.configured || !c.enabled) return 'off';
  return c.lastError ? 'warn' : 'ok';
}

export function channelStatusText(c: NotifyChannel): string {
  if (!c.configured) return nt('notSetUp');
  if (!c.enabled) return nt('off');
  return c.lastError ? nt('error') : nt('on');
}

/** 502 channel_failed carries a fixed German message from the core. */
export function channelTestErrorText(err: unknown): string {
  if (isApiError(err, 'channel_failed'))
    return err.hint ? nt('testFailedHint', { hint: err.hint }) : nt('testFailed');
  return errorText(err);
}

export interface ChannelForm {
  discordWebhook: string;
  telegramBotToken: string;
  telegramChatId: string;
  ntfyServer: string;
  ntfyTopic: string;
  ntfyToken: string;
  /** Remove the stored ntfy token. */
  removeNtfyToken: boolean;
}

export type ChannelErrors = Partial<Record<keyof ChannelForm, string>>;

export function channelToForm(c: NotifyChannel): ChannelForm {
  return {
    discordWebhook: '',
    telegramBotToken: '',
    telegramChatId: '',
    ntfyServer: c.server ?? (c.id === 'ntfy' ? NTFY_DEFAULT_SERVER : ''),
    ntfyTopic: '',
    ntfyToken: '',
    removeNtfyToken: false,
  };
}

/**
 * Secret fields of the channel from the form (empty = keep). A channel that is not
 * configured yet needs all of its required secrets in one request.
 */
export function buildChannelSecrets(
  c: NotifyChannel,
  f: ChannelForm,
): { patch: NotifyChannelUpdateRequest; errors: ChannelErrors } {
  const patch: NotifyChannelUpdateRequest = {};
  const errors: ChannelErrors = {};
  const need = !c.configured;

  function take<K extends keyof ChannelForm & keyof NotifyChannelUpdateRequest>(
    key: K,
    schema: { safeParse(v: unknown): { success: boolean } },
    msg: string,
    missing: string,
  ): void {
    const v = String(f[key]).trim();
    if (!v) {
      if (need) errors[key] = missing;
      return;
    }
    if (!schema.safeParse(v).success) errors[key] = msg;
    else (patch as Record<string, unknown>)[key] = v;
  }

  if (c.id === 'discord') {
    take('discordWebhook', discordWebhookSchema, nt('expectWebhook'), nt('webhookMissing'));
  } else if (c.id === 'telegram') {
    take('telegramBotToken', telegramBotTokenSchema, nt('expectBotToken'), nt('botTokenMissing'));
    take('telegramChatId', telegramChatIdSchema, nt('expectChatId'), nt('chatIdMissing'));
  } else {
    const server = f.ntfyServer.trim() || NTFY_DEFAULT_SERVER;
    const serverChanged = server !== (c.server ?? NTFY_DEFAULT_SERVER);
    if (serverChanged || need) {
      if (!integrationUrlSchema.safeParse(server).success) errors.ntfyServer = nt('expectUrl');
      else if (serverChanged || !c.server) patch.ntfyServer = server;
    }
    // A new server drops topic and token in the core: ask for the topic again.
    take('ntfyTopic', ntfyTopicSchema, nt('expectTopic'), nt('topicMissing'));
    if (serverChanged && !need && !patch.ntfyTopic && !errors.ntfyTopic)
      errors.ntfyTopic = nt('newServerTopic');
    const token = f.ntfyToken.trim();
    if (token) {
      if (!ntfyTokenSchema.safeParse(token).success) errors.ntfyToken = nt('expectNtfyToken');
      else patch.ntfyToken = token;
    } else if (f.removeNtfyToken && c.tokenSet) {
      patch.ntfyToken = null;
    }
  }
  return { patch, errors };
}
