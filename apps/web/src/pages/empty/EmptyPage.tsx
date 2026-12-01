import type { ReactElement } from 'react';
import { common } from '../../i18n/common.js';
import { useT } from '../../i18n/dict.js';

/** Placeholder for nav targets that get content in later milestones. */
export function EmptyPage(): ReactElement {
  const t = useT(common);
  return <p className="app-empty">{t('emptyPage')}</p>;
}

export function NotFoundPage(): ReactElement {
  const t = useT(common);
  return <p className="app-empty">{t('notFound')}</p>;
}
