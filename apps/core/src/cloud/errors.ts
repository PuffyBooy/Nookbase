import type { CloudErrorText } from '@hz/shared';

/** A failure of a cloud provider call: one of the fixed CLOUD_ERRORS, never a remote body. */
export class CloudError extends Error {
  constructor(
    readonly text: CloudErrorText,
    /** Retrying later may help (network, timeout, throttling, 5xx, a busy resource). */
    readonly transient = false,
  ) {
    super(text);
    this.name = 'CloudError';
  }
}
