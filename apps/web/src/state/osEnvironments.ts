import { useAtomValue } from "@effect/atom-react";
import { OS_ENVIRONMENT_PICK_PATH, OsEnvironmentPickResult } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";

import { environmentCatalog } from "../connection/catalog";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { environmentPresentations } from "./presentation";

/**
 * Executor OS fork: this client reached T3 through the OS, so its primary environment's other
 * machines come from the OS (no linking, pairing or per-machine sign-in) and "Auto" asks the
 * OS placement policy. False whenever the primary does not say so, which is every upstream server.
 */
export const osEnvironmentsAtom = Atom.make((get) => {
  const primaryEnvironmentId = get(primaryEnvironmentIdAtom);
  if (primaryEnvironmentId === null) return false;
  return (
    get(environmentPresentations.serverConfigsAtom).get(primaryEnvironmentId)?.environment
      .capabilities.osEnvironments === true
  );
}).pipe(Atom.withLabel("os-environments"));

/** Where to ask the OS for a placement: the primary's origin, while it is an OS base. */
export const osPrimaryHttpBaseUrlAtom = Atom.make((get) => {
  if (!get(osEnvironmentsAtom)) return null;
  const primaryEnvironmentId = get(primaryEnvironmentIdAtom);
  if (primaryEnvironmentId === null) return null;
  const target = get(environmentCatalog.catalogValueAtom).entries.get(primaryEnvironmentId)?.target;
  return target?._tag === "PrimaryConnectionTarget" ? target.httpBaseUrl : null;
}).pipe(Atom.withLabel("os-environments:primary-http-base-url"));

export function useOsEnvironments(): boolean {
  return useAtomValue(osEnvironmentsAtom);
}

const decodePick = Schema.decodeUnknownOption(OsEnvironmentPickResult);
const decodeFailure = Schema.decodeUnknownOption(
  Schema.Struct({ error: Schema.Struct({ message: Schema.String }) }),
);

/** The kernel gives a placement two minutes, which may start a machine; then a little for the reply. */
const PICK_TIMEOUT_MS = 130_000;

/**
 * Asks the OS placement policy where the next thread runs. Each call may make the OS start a
 * machine, so it runs once per send, never for a preview. Fails with the server's words, or
 * `timedOut` when no answer came in time.
 */
export async function pickOsEnvironment(
  httpBaseUrl: string,
): Promise<
  | { readonly ok: true; readonly pick: OsEnvironmentPickResult }
  | { readonly ok: false; readonly message: string | null; readonly timedOut?: true }
> {
  let response: Response;
  let body: unknown;
  try {
    response = await fetch(new URL(OS_ENVIRONMENT_PICK_PATH, httpBaseUrl), {
      method: "POST",
      credentials: "include",
      signal: AbortSignal.timeout(PICK_TIMEOUT_MS),
    });
    body = await response.json().catch(() => null);
  } catch (error) {
    return error instanceof DOMException && error.name === "TimeoutError"
      ? { ok: false, message: null, timedOut: true }
      : { ok: false, message: null };
  }
  if (response.ok) {
    const pick = decodePick(body);
    if (Option.isSome(pick)) return { ok: true, pick: pick.value };
  }
  return { ok: false, message: Option.getOrNull(decodeFailure(body))?.error.message ?? null };
}
