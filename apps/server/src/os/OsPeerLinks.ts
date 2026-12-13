/**
 * Executor OS fork (`os-link`): links are the app's other OS units. Nothing is
 * linked, paired or forgotten here; the OS adds and removes machines, and its
 * kernel vouches for every call it forwards to one.
 */
import {
  type EnvironmentId,
  managedCapabilityDenial,
  PeerLinkError,
  type PeerLinkSummary,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as PeerLinks from "../peer/PeerLinks.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as OsEnvironments from "./OsEnvironments.ts";
import * as OsKernel from "./OsKernel.ts";
import * as OsUnits from "./OsUnits.ts";

const MANAGED_BY_OS =
  "Machines are added and removed by the Executor OS, so there is nothing to link or forget here.";

// Never ends: the OS, not a T3 session, decides how long a machine is trusted.
const NEVER = DateTime.makeUnsafe("9999-12-31T23:59:59.999Z");

const storage = (error: OsEnvironments.OsEnvironmentsError) =>
  new PeerLinkError({ reason: "unreachable", message: error.message });

export const make = Effect.gen(function* () {
  const config = yield* OsKernel.osKernelConfig;
  const environments = yield* OsEnvironments.OsEnvironments;
  const requestHeaders = OsUnits.originRequestHeaders(config);
  // A managed policy that turns links off turns off the OS's machines here too.
  const disabled = managedCapabilityDenial(
    (yield* ServerSettings.ServerSettingsService).managedPolicy,
    "linkedEnvironments",
  );

  const summary = (entry: OsEnvironments.OsEnvironmentEntry): PeerLinkSummary => ({
    environmentId: entry.environmentId,
    label: entry.label,
    urls: [entry.httpBaseUrl],
    access: "full-access",
    linkedAt: NEVER,
    expiresAt: NEVER,
    lastReachedAt: null,
    lastError: entry.ready ? null : "The OS does not report it ready.",
    status: entry.ready ? "reachable" : "unreachable",
  });

  const list = environments.list.pipe(
    Effect.map((entries) =>
      entries.map((entry) =>
        disabled === undefined
          ? summary(entry)
          : { ...summary(entry), status: "unreachable" as const, lastError: disabled },
      ),
    ),
    Effect.mapError(storage),
  );

  const find = (environmentId: EnvironmentId) =>
    environments.list.pipe(
      Effect.map((entries) =>
        Option.fromNullishOr(entries.find((entry) => entry.environmentId === environmentId)),
      ),
      Effect.mapError(storage),
    );

  const refuse = Effect.fail(new PeerLinkError({ reason: "disabled", message: MANAGED_BY_OS }));

  return {
    disabled,
    link: () => refuse,
    linkUnlessLinked: () => refuse,
    list,
    names: list.pipe(
      Effect.map((links) => links.map(({ environmentId, label }) => ({ environmentId, label }))),
    ),
    get: (environmentId) => find(environmentId).pipe(Effect.map(Option.map(summary))),
    unlink: () => refuse,
    resolve: (environmentId) =>
      disabled !== undefined
        ? Effect.fail(new PeerLinkError({ reason: "disabled", message: disabled }))
        : find(environmentId).pipe(
            Effect.flatMap(
              Option.match({
                onNone: () =>
                  Effect.fail(
                    new PeerLinkError({
                      reason: "unknown_link",
                      message: `No machine of this Executor OS answers as ${environmentId}.`,
                    }),
                  ),
                onSome: (entry) =>
                  entry.ready
                    ? Effect.succeed({
                        link: summary(entry),
                        url: entry.httpBaseUrl,
                        token: "",
                        capabilities: entry.capabilities,
                        requestHeaders,
                      })
                    : Effect.fail(
                        new PeerLinkError({
                          reason: "unreachable",
                          message: `${entry.label} is not ready on the Executor OS.`,
                        }),
                      ),
              }),
            ),
          ),
    recordOutcome: () => Effect.void,
    recordExpiry: () => Effect.void,
  } satisfies PeerLinks.PeerLinks["Service"];
});
