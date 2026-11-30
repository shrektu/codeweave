import { useState, type JSX } from "react";

import { PermissionProfile } from "../../domain/types";

import { Dialog } from "./Dialog";
import { PERMISSION_STRINGS } from "./permissionStrings";

export interface BypassConfirmDialogProps {
  readonly onConfirm: () => void;
  readonly onClose: () => void;
}

export function BypassConfirmDialog({
  onConfirm,
  onClose,
}: BypassConfirmDialogProps): JSX.Element {
  return (
    <Dialog title={PERMISSION_STRINGS.bypassConfirmTitle} onClose={onClose}>
      <p>{PERMISSION_STRINGS.bypassConfirmBody}</p>
      <div className="dialog-actions">
        <button type="button" className="btn" onClick={onClose}>
          {PERMISSION_STRINGS.bypassConfirmCancel}
        </button>
        <button type="button" className="btn pri" onClick={onConfirm}>
          {PERMISSION_STRINGS.bypassConfirmAction}
        </button>
      </div>
    </Dialog>
  );
}

export interface BypassGuard {
  readonly dialog: JSX.Element | null;
  readonly request: (profile: PermissionProfile) => void;
}

export function useBypassGuard(
  onConfirmed: (profile: PermissionProfile) => void,
): BypassGuard {
  const [pending, setPending] = useState<PermissionProfile | null>(null);
  return {
    request: (profile) => {
      if (profile === PermissionProfile.bypass) {
        setPending(profile);
        return;
      }
      onConfirmed(profile);
    },
    dialog:
      pending === null ? null : (
        <BypassConfirmDialog
          onClose={() => {
            setPending(null);
          }}
          onConfirm={() => {
            setPending(null);
            onConfirmed(pending);
          }}
        />
      ),
  };
}
