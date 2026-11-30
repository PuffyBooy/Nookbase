import type { ReactElement } from 'react';
import { logoUrl, useInstanceName } from '../lib/appearance.js';
import { useAuthState } from '../lib/useAuthState.js';

/**
 * The mark from design/assets/Logos as CSS (hz-mark) plus the name. After sign-in the
 * installation's own logo and name (M42 wizard) replace mark and product name.
 */
export function Brand(): ReactElement {
  const name = useInstanceName();
  const logo = logoUrl(useAuthState().data?.appearance?.logoVersion);
  return (
    <div className="app-brand">
      {logo ? (
        <img className="app-brand-logo" src={logo} alt="" />
      ) : (
        <span className="hz-mark" aria-hidden={true}>
          <span />
        </span>
      )}
      <span>{name.short}</span>
    </div>
  );
}
