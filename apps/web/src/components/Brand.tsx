import { PRODUCT_SHORT_NAME } from '@hz/shared';
import type { ReactElement } from 'react';
import { logoUrl, useInstanceName } from '../lib/appearance.js';
import { useAuthState } from '../lib/useAuthState.js';

/** The mark from design/assets/Logos as CSS (hz-mark) plus a name, or an own logo. */
export function BrandMark({
  name = PRODUCT_SHORT_NAME,
  logo = null,
}: {
  name?: string;
  logo?: string | null;
}): ReactElement {
  return (
    <div className="app-brand">
      {logo ? (
        <img className="app-brand-logo" src={logo} alt="" />
      ) : (
        <span className="hz-mark" aria-hidden={true}>
          <span />
        </span>
      )}
      <span>{name}</span>
    </div>
  );
}

/**
 * Brand of the admin app: after sign-in the installation's own logo and name (M42 wizard)
 * replace mark and product name. Pages without an admin session (wall tablet) use BrandMark.
 */
export function Brand(): ReactElement {
  const name = useInstanceName();
  const logo = logoUrl(useAuthState().data?.appearance?.logoVersion);
  return <BrandMark name={name.short} logo={logo ?? null} />;
}
