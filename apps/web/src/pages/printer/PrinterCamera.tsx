import { useEffect, useState, type ReactElement } from 'react';
import { Button } from '@hz/ui';

/** Camera frame through the core (never directly from the printer), refreshed every `everyMs`. */
export function PrinterCamera({
  src,
  everyMs,
  label,
}: {
  src: string;
  everyMs: number;
  label: string;
}): ReactElement {
  const [t, setT] = useState(() => Date.now());
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const h = setInterval(() => setT(Date.now()), everyMs);
    return () => clearInterval(h);
  }, [everyMs]);
  if (failed) {
    return (
      <p className="app-text" role="status">
        Kamerabild nicht verfügbar.{' '}
        <Button size="sm" variant="ghost" onClick={() => setFailed(false)}>
          Erneut laden
        </Button>
      </p>
    );
  }
  const sep = src.includes('?') ? '&' : '?';
  return (
    <img
      className="app-printer-cam"
      src={`${src}${sep}t=${t}`}
      alt={label}
      onError={() => setFailed(true)}
    />
  );
}
