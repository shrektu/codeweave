import type { JSX } from "react";

import { profileSupport } from "../../domain/permissionModes";
import { PermissionProfile } from "../../domain/types";
import type { SessionView } from "../../shared/views";
import { PROFILE_OPTIONS } from "../profileOptions";
import { useApp } from "../services";
import { useAsyncAction } from "../useAsyncAction";

import { useBypassGuard } from "./BypassConfirmDialog";
import { PERMISSION_STRINGS } from "./permissionStrings";

export interface PermissionModeSelectProps {
  readonly session: SessionView;
}

function selectedProfile(value: string): PermissionProfile | null {
  return (
    PROFILE_OPTIONS.find((option) => option.value === value)?.value ?? null
  );
}

export function PermissionModeSelect({
  session,
}: PermissionModeSelectProps): JSX.Element {
  const { client } = useApp();
  const change = useAsyncAction();
  const guard = useBypassGuard((profile) => {
    void change.run(async () => {
      try {
        await client.request("session/setProfile", {
          sessionId: session.id,
          profile,
        });
      } catch (caught: unknown) {
        throw new Error(PERMISSION_STRINGS.modeChangeFailed, { cause: caught });
      }
    });
  });

  return (
    <div className="permission-mode">
      <select
        aria-label={PERMISSION_STRINGS.modeSelectLabel}
        value={session.profile}
        onChange={(event) => {
          const target = selectedProfile(event.target.value);
          if (target !== null) {
            guard.request(target);
          }
        }}
      >
        {PROFILE_OPTIONS.map((option) => {
          const support = profileSupport(session.activeProvider, option.value);
          return (
            <option
              key={option.value}
              value={option.value}
              disabled={!support.available}
              title={
                support.available
                  ? undefined
                  : PERMISSION_STRINGS.modeUnavailableAgy
              }
            >
              {option.label}
            </option>
          );
        })}
      </select>
      {session.profile === PermissionProfile.bypass && (
        <span className="mode-chip danger">
          {PERMISSION_STRINGS.bypassChipLabel}
        </span>
      )}
      {change.error !== null && <p className="error">{change.error}</p>}
      {guard.dialog}
    </div>
  );
}
