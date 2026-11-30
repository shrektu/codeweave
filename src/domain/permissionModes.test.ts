import { describe, expect, it } from "vitest";

import { UnsupportedProfileReason, profileSupport } from "./permissionModes";
import { PermissionProfile, ProviderId } from "./types";

const PROFILES: readonly PermissionProfile[] = [
  PermissionProfile.bypass,
  PermissionProfile.unattended,
  PermissionProfile.acceptEdits,
  PermissionProfile.ask,
  PermissionProfile.plan,
];
const PROVIDERS: readonly ProviderId[] = [
  ProviderId.claude,
  ProviderId.codex,
  ProviderId.gemini,
  ProviderId.opencode,
];

describe("permission profile support", () => {
  it("profile_support_matrix", () => {
    for (const provider of PROVIDERS) {
      for (const profile of PROFILES) {
        const unsupported =
          provider === ProviderId.gemini &&
          (profile === PermissionProfile.ask ||
            profile === PermissionProfile.acceptEdits);
        expect(
          profileSupport(provider, profile),
          `${provider}/${profile}`,
        ).toEqual(
          unsupported
            ? {
                available: false,
                reason: UnsupportedProfileReason.agyHeadless,
              }
            : { available: true },
        );
      }
    }
  });

  it("agy_headless_reason_is_stable", () => {
    expect(UnsupportedProfileReason.agyHeadless).toBe("agy_headless");
    expect(profileSupport(ProviderId.gemini, PermissionProfile.ask)).toEqual({
      available: false,
      reason: "agy_headless",
    });
  });
});
