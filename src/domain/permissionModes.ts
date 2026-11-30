import { PermissionProfile, ProviderId } from "./types";

export const UnsupportedProfileReason = {
  agyHeadless: "agy_headless",
} as const;
export type UnsupportedProfileReason =
  (typeof UnsupportedProfileReason)[keyof typeof UnsupportedProfileReason];

export type ProfileSupport =
  | { readonly available: true }
  | {
      readonly available: false;
      readonly reason: UnsupportedProfileReason;
    };

export function profileSupport(
  provider: ProviderId,
  profile: PermissionProfile,
): ProfileSupport {
  const headless =
    provider === ProviderId.gemini &&
    (profile === PermissionProfile.ask ||
      profile === PermissionProfile.acceptEdits);
  return headless
    ? { available: false, reason: UnsupportedProfileReason.agyHeadless }
    : { available: true };
}
