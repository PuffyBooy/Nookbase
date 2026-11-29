import type { ContainerSummary } from '@hz/shared';
import { createContext, useContext, useState, type ReactElement, type ReactNode } from 'react';
import { RemoveContainerDialog } from './RemoveContainerDialog.js';
import { StackDownDialog } from './StackDownDialog.js';

/**
 * Removing a container or a whole stack makes its row (or group) disappear with the next
 * live inventory, often before the core answers. These dialogs therefore live above the
 * rows (in ContainerGroups), so the step-up and the "ist entfernt" confirmation stay.
 */
export type PendingDialog =
  | { kind: 'remove'; container: ContainerSummary }
  | { kind: 'down'; serverId: string; serverName: string; project: string };

const Ctx = createContext<((d: PendingDialog) => void) | null>(null);

/** Opens a dialog in the nearest host; null outside of one (callers render it locally). */
export function useContainerDialogs(): ((d: PendingDialog) => void) | null {
  return useContext(Ctx);
}

export function ContainerDialogsHost({ children }: { children: ReactNode }): ReactElement {
  const [open, setOpen] = useState<PendingDialog | null>(null);
  const close = (): void => setOpen(null);
  return (
    <Ctx.Provider value={setOpen}>
      {children}
      {open ? <PendingDialogView d={open} onClose={close} /> : null}
    </Ctx.Provider>
  );
}

export function PendingDialogView({
  d,
  onClose,
}: {
  d: PendingDialog;
  onClose: () => void;
}): ReactElement {
  return d.kind === 'remove' ? (
    <RemoveContainerDialog container={d.container} onClose={onClose} />
  ) : (
    <StackDownDialog
      serverId={d.serverId}
      serverName={d.serverName}
      project={d.project}
      onClose={onClose}
    />
  );
}
