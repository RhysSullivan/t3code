// The trust-proxy patch's part of the kernel's shape: who a forwarded request's caller is.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Digest is effectful; request auth compares the unit token synchronously.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Raw Node routes (upgrades, proxies) read the IncomingMessage's own headers.
import * as NodeHttp from "node:http";
import * as Context from "effect/Context";
import * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Headers from "effect/http/Headers";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

import {
  decodeOsCaller,
  OS_CALLER_HEADER,
  OS_KERNEL_HEADERS,
  OS_UNIT_TOKEN_HEADER,
  osKernelConfig,
  type OsKernelConfig,
  type OsPrincipal,
} from "./OsKernel.ts";

const sha256 = (value: string) => NodeCrypto.createHash("sha256").update(value).digest();

/**
 * The caller the kernel vouches for on a forwarded request: `X-Os-Caller`, when
 * trust-proxy is on and `X-Os-Unit-Token` is this unit's token (compared in
 * constant time). None for anything else, so the request falls through to the
 * app's own auth.
 */
export const trustedOsCaller = (
  config: Pick<OsKernelConfig, "trustProxy" | "unitToken">,
  headers: Readonly<Record<string, string | undefined>>,
): Option.Option<OsPrincipal> => {
  if (!config.trustProxy || Option.isNone(config.unitToken)) return Option.none();
  const expected = Redacted.value(config.unitToken.value);
  const presented = headers[OS_UNIT_TOKEN_HEADER];
  const caller = headers[OS_CALLER_HEADER];
  if (expected.length === 0 || presented === undefined || caller === undefined) {
    return Option.none();
  }
  if (!Mac.timingSafeEqual(sha256(presented), sha256(expected))) return Option.none();
  return decodeOsCaller(caller);
};

/** Who a caller is, without `actor` (free text that changes per call): a device, a unit instance or the base. */
export const osCallerIdentity = (caller: OsPrincipal): string =>
  JSON.stringify(
    caller.kind === "device"
      ? ["device", caller.device]
      : caller.kind === "unit"
        ? ["unit", caller.app, caller.unit, caller.device]
        : ["base"],
  );

/** How a caller reads in a list of sessions. */
export const osCallerLabel = (caller: OsPrincipal): string =>
  caller.kind === "device"
    ? `OS device ${caller.device}`
    : caller.kind === "unit"
      ? `OS unit ${caller.app}.${caller.unit} on ${caller.device}`
      : "OS base";

/** The caller the kernel vouched for on the request being handled, read at the HTTP edge. */
export const ForwardedOsCaller = Context.Reference<Option.Option<OsPrincipal>>(
  "t3/os/ForwardedOsCaller",
  { defaultValue: Option.none },
);

/**
 * Reads the kernel's headers once, before routing, then removes them, so no route, proxy,
 * stored payload or log sees the unit token or a client's forwarder credential. Auth reads
 * the verified caller from `ForwardedOsCaller` instead.
 */
export const withOsKernelHeaders =
  (config: Pick<OsKernelConfig, "trustProxy" | "unitToken">) =>
  <A, E, R>(httpEffect: Effect.Effect<A, E, R>) =>
    Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => {
      if (!OS_KERNEL_HEADERS.some((name) => request.headers[name] !== undefined)) {
        return httpEffect;
      }
      const caller = trustedOsCaller(config, request.headers);
      const source = request.source;
      if (source instanceof NodeHttp.IncomingMessage) {
        for (const name of OS_KERNEL_HEADERS) delete source.headers[name];
        const raw = source.rawHeaders;
        for (let index = raw.length - 2; index >= 0; index -= 2) {
          if ((OS_KERNEL_HEADERS as ReadonlyArray<string>).includes(raw[index]!.toLowerCase())) {
            raw.splice(index, 2);
          }
        }
      }
      return httpEffect.pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          request.modify({ headers: Headers.removeMany(request.headers, OS_KERNEL_HEADERS) }),
        ),
        Effect.provideService(ForwardedOsCaller, caller),
      );
    });

/** Under the OS, every route sits behind `withOsKernelHeaders`. Without OS env it is absent. */
export const layerHttpEdge = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* osKernelConfig.pipe(Effect.orDie);
    if (!config.enabled && !config.trustProxy && Option.isNone(config.unitToken)) {
      return Layer.empty;
    }
    if (config.trustProxy && Option.isNone(config.unitToken)) {
      yield* Effect.logWarning(
        "T3CODE_TRUST_PROXY is set without OS_UNIT_TOKEN; no request is trusted.",
      );
    }
    return HttpRouter.middleware(withOsKernelHeaders(config), { global: true });
  }),
);
