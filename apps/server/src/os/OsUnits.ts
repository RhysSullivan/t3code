/**
 * Executor OS fork (`os-link`): the kernel's units and placement, as far as T3
 * reads them. The kernel's wire shape stays under `os/`; a contract change to
 * `units.list` or `devices.pick` is an edit here.
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a synchronous digest of a request key, as in OsCaller.ts.
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { FetchHttpClient } from "effect/http";

import {
  callAction,
  OS_FORWARDER_HEADER,
  type OsKernelConfig,
  type OsPrincipal,
} from "./OsKernel.ts";

const Generation = Schema.Struct({ state: Schema.String });

/** the OS kernel's model `UnitStatus`, as far as os-link reads it. */
export const OsUnitStatus = Schema.Struct({
  app: Schema.String,
  name: Schema.String,
  device: Schema.optionalKey(Schema.String),
  /** The generation that serves its endpoints now; absent before the first one is ready. */
  serving: Schema.optionalKey(Generation),
  /** Summary: a failed or in-progress update's state, else `serving`'s. */
  state: Schema.String,
  reason: Schema.optionalKey(Schema.String),
  /**
   * An address for every exposed endpoint, by endpoint name. Opaque, and the same on every
   * device: the base answers it on its own machine, a device's loopback forwarder elsewhere.
   */
  urls: Schema.Record(Schema.String, Schema.String),
  /** The same endpoints on the base's `--origin` names, for clients with no forwarder. */
  originUrls: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
export type OsUnitStatus = typeof OsUnitStatus.Type;

/** The HTTP endpoint T3's units expose (`expose.http.web` in the app's Alchemy file). */
export const OS_WEB_ENDPOINT = "web";

/** The unit of T3's app on the base. */
export const OS_SERVER_UNIT = "server";

/** The unit of T3's app placed on every machine labelled for agent work (`placement: { each }`). */
export const OS_WORKER_UNIT = "worker";

const T3_UNITS: ReadonlySet<string> = new Set([OS_SERVER_UNIT, OS_WORKER_UNIT]);

// A TCP endpoint's `tcp://` address has the opaque origin "null", which must never be trusted.
const webOrigin = (url: string | undefined): Option.Option<string> => {
  const parsed = url === undefined ? null : URL.parse(url);
  return parsed !== null && (parsed.protocol === "http:" || parsed.protocol === "https:")
    ? Option.some(parsed.origin)
    : Option.none();
};

/** Where a unit serves T3 over HTTP: the `web` endpoint of T3's server or a worker, nothing else. */
export const t3WebUrl = (unit: OsUnitStatus): Option.Option<string> => {
  const url = unit.urls[OS_WEB_ENDPOINT];
  return T3_UNITS.has(unit.name) && Option.isSome(webOrigin(url))
    ? Option.fromNullishOr(url)
    : Option.none();
};

/** The browser origins a unit serves T3's pages at: its `web` endpoint, on `urls` and `originUrls`. */
export const t3WebOrigins = (unit: OsUnitStatus): ReadonlyArray<string> =>
  T3_UNITS.has(unit.name)
    ? [unit.urls[OS_WEB_ENDPOINT], unit.originUrls?.[OS_WEB_ENDPOINT]].flatMap((url) =>
        Option.toArray(webOrigin(url)),
      )
    : [];

/** Whether a unit serves requests now: a failed or pending update leaves the serving one up. */
export const osUnitReady = (unit: OsUnitStatus): boolean => unit.serving?.state === "ready";

/** The units of this unit's own app, other than this instance: `units.list {app}`. */
export const listSiblingUnits = Effect.fn("OsUnits.listSiblingUnits")(function* (
  config: OsKernelConfig,
) {
  const app = Option.getOrUndefined(config.app);
  const unit = Option.getOrUndefined(config.unit);
  const device = Option.getOrUndefined(config.device);
  const { units } = yield* callAction(
    config,
    "units.list",
    app === undefined ? {} : { app },
    Schema.Struct({ units: Schema.Array(OsUnitStatus) }),
  );
  return units.filter(
    (candidate) =>
      candidate.app === app && !(candidate.name === unit && candidate.device === device),
  );
});

/** The devices T3's worker unit runs on (its `each` selector in the app's Alchemy file). */
export const OS_WORKER_SELECT = { labels: { "agent-work": "true" } } as const;

/**
 * Asks the OS where the next thread goes: `devices.pick` with no `pick` named,
 * so the base's default placement policy decides (the `placement` app running
 * `config/placement.ts`). A policy may start a device for it, so call this
 * once per thread, never to preview.
 */
export const pickDevice = (
  config: OsKernelConfig,
  options: { readonly actor?: string; readonly requestKey?: string } = {},
) =>
  callAction(
    config,
    "devices.pick",
    {
      placement: { select: OS_WORKER_SELECT },
      unit: OS_WORKER_UNIT,
      ...Option.match(config.app, { onNone: () => ({}), onSome: (app) => ({ app }) }),
    },
    Schema.Struct({ device: Schema.String }),
    {
      ...(options.actor === undefined ? {} : { actor: options.actor }),
      // A retried launch gets the kernel's first answer, so it cannot land on a second device.
      ...(options.requestKey === undefined
        ? {}
        : {
            callId: `t3-auto:${NodeCrypto.createHash("sha256").update(options.requestKey).digest("hex")}`,
          }),
    },
  ).pipe(Effect.map(({ device }) => device));

/**
 * Sent with every request to another unit's address, so `X-Os-Caller` names this unit. The kernel
 * passes `Authorization` through to the app, so the token rides in the header it consumes on
 * origins (kernel/names.ts `HEADER_FORWARDER`).
 */
export const originRequestHeaders = (config: OsKernelConfig): Readonly<Record<string, string>> =>
  Option.match(config.token, {
    onNone: () => ({}),
    onSome: (token) => ({ [OS_FORWARDER_HEADER]: Redacted.value(token) }),
  });

/**
 * For every request that carries `originRequestHeaders`: fetch keeps custom headers on a redirect
 * to another origin, so a redirect fails instead of taking this unit's OS token with it.
 */
export const refuseRedirects = <A, E, R>(request: Effect.Effect<A, E, R>) =>
  Effect.provideService(request, FetchHttpClient.RequestInit, { redirect: "error" });

/**
 * Whether the kernel's verified caller is another unit of this unit's own app (T3's server or a
 * worker): the OS links those, so they get what a peer link gets.
 */
export const isSiblingUnit = (config: OsKernelConfig, caller: OsPrincipal): boolean =>
  config.enabled && caller.kind === "unit" && Option.contains(config.app, caller.app);
