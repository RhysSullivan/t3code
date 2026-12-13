// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Digest is effectful; the session id is derived synchronously per request.
import * as NodeCrypto from "node:crypto";
import { AuthSessionId, type AuthClientMetadataDeviceType } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { osCallerIdentity, osCallerLabel } from "../os/OsCaller.ts";
import type { OsPrincipal } from "../os/OsKernel.ts";

/**
 * Trust-proxy (`T3CODE_TRUST_PROXY=1`): the OS kernel has already checked the device or
 * unit before forwarding, so each caller it vouches for gets one full-access session row.
 * The row is what Sharing & access lists and revokes; a revoked row admits nothing here.
 */
export const OS_PROXY_SESSION_PREFIX = "os-proxy-";
export const OS_PROXY_SESSION_SUBJECT = "os-proxy";
// The database requires an expiry; the kernel, not T3, decides how long a device stays trusted.
export const OS_PROXY_SESSION_EXPIRES_AT = DateTime.makeUnsafe("9999-12-31T23:59:59.999Z");

export const osProxySessionId = (caller: OsPrincipal): AuthSessionId =>
  AuthSessionId.make(
    `${OS_PROXY_SESSION_PREFIX}${NodeCrypto.createHash("sha256").update(osCallerIdentity(caller)).digest("hex")}`,
  );

export const osProxyClient = (
  caller: OsPrincipal,
): { readonly label: string; readonly deviceType: AuthClientMetadataDeviceType } => ({
  label: osCallerLabel(caller),
  deviceType: caller.kind === "device" ? "unknown" : "bot",
});
