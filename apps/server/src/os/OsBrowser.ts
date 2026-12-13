// The os-browser patch's part of the kernel's shape: which account a preview profile is, and
// how T3 gets that account's browser over CDP.
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { HttpClient } from "effect/http";

import { callAction, type OsKernelConfig, OsKernelError } from "./OsKernel.ts";

/** `T3CODE_OS_BROWSER_ACCOUNT`: the account T3's default browser profile is. */
export const osBrowserAccount = Config.String("T3CODE_OS_BROWSER_ACCOUNT").pipe(
  Config.withDefault("default"),
);

const AccountsCdpOutput = Schema.Struct({ wsUrl: Schema.String });

/**
 * `accounts.cdp {name, device}`: a CDP endpoint for the account's browser context, its
 * pages running on `device` (default: the device this unit runs on).
 */
export const accountsCdp = (
  config: OsKernelConfig,
  input: { readonly name: string; readonly device?: string },
): Effect.Effect<{ readonly wsUrl: string }, OsKernelError, HttpClient.HttpClient> => {
  const device = input.device ?? Option.getOrUndefined(config.device);
  if (device === undefined) {
    return Effect.fail(
      new OsKernelError({
        action: "accounts.cdp",
        tag: "not_configured",
        detail: "OS_DEVICE is not set",
      }),
    );
  }
  return callAction(config, "accounts.cdp", { name: input.name, device }, AccountsCdpOutput);
};
