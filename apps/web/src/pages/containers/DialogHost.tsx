import { createContext, useContext, useState, type ReactElement, type ReactNode } from 'react';

type Show = (dialog: ReactElement | null) => void;

const HostContext = createContext<Show | null>(null);

/**
 * Keeps a dialog mounted above the container rows (M23). Removing a container or
 * taking a stack down makes its row disappear with the next live update; a dialog
 * rendered inside that row would vanish before it can say "entfernt". Nested hosts
 * reuse the outer one, so the dialog survives the list becoming empty, too.
 */
export function DialogHost({ children }: { children: ReactNode }): ReactElement {
  const outer = useContext(HostContext);
  const [dialog, setDialog] = useState<ReactElement | null>(null);
  if (outer) return <>{children}</>;
  return (
    <HostContext.Provider value={setDialog}>
      {children}
      {dialog}
    </HostContext.Provider>
  );
}

/**
 * [what to render in place, show]. Inside a DialogHost the dialog goes to the host
 * and nothing is rendered in place; without one it stays local.
 */
export function useDetachedDialog(): [ReactElement | null, Show] {
  const host = useContext(HostContext);
  const [local, setLocal] = useState<ReactElement | null>(null);
  return host ? [null, host] : [local, setLocal];
}
