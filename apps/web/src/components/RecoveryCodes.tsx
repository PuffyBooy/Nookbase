import { useState, type ReactElement } from 'react';
import { Button } from '@hz/ui';
import { useT } from '../i18n/dict.js';
import { setupDict } from '../pages/setup/i18n.js';

/** The 10 recovery codes, numbered, with a copy button. */
export function RecoveryCodes({ codes }: { codes: string[] }): ReactElement {
  const [copied, setCopied] = useState<'ok' | 'fail' | null>(null);
  const t = useT(setupDict);

  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(codes.join('\n'));
      setCopied('ok');
    } catch {
      setCopied('fail');
    }
  }

  return (
    <div className="hz-form">
      <ol className="app-codes" aria-label={t('codesLabel')} data-testid="recovery-codes">
        {codes.map((c, i) => (
          <li key={c}>
            <span className="app-codes-n" aria-hidden={true}>
              {i + 1}
            </span>
            <span>{c}</span>
          </li>
        ))}
      </ol>
      <div className="hz-form-actions">
        <span className="hz-field-hint" role="status">
          {copied === 'ok' ? t('copiedOk') : copied === 'fail' ? t('copiedFail') : ''}
        </span>
        <Button icon="copy" onClick={() => void copy()}>
          {t('copy')}
        </Button>
      </div>
    </div>
  );
}
