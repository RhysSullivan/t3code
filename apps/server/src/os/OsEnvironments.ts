/**
 * Executor OS fork (`os-link`): this environment's other machines are the other
 * units of this app, which the OS lists and serves each at its own address.
 * Nothing is linked or paired: the kernel vouches for every request it forwards.
 */
import {
  EnvironmentId,
  ExecutionEnvironmentDescriptor,
  type ExecutionEnvironmentCapabilities,
  type OsEnvironment,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/http";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as OsKernel from "./OsKernel.ts";
import * as OsUnits from "./OsUnits.ts";

export class OsEnvironmentsError extends Schema.TaggedError<OsEnvironmentsError>()(
  "OsEnvironmentsError",
  { message: Schema.String },
) {}

/** An OS environment with what it said it can do when it last answered. */
export interface OsEnvironmentEntry extends OsEnvironment {
  readonly capabilities: ExecutionEnvironmentCapabilities;
}

export class OsEnvironments extends Context.Service<
  OsEnvironments,
  {
    /** `T3CODE_OS=1`. Everything below is empty or fails without it. */
    readonly enabled: boolean;
    /**
     * The app's other units that serve T3 over HTTP and have answered as a T3
     * environment at least once. A unit that is not ready keeps the identity
     * it last answered with.
     */
    readonly list: Effect.Effect<ReadonlyArray<OsEnvironmentEntry>, OsEnvironmentsError>;
    /**
     * Where the OS placement policy puts the next thread: one of `list`, or
     * this environment. Each call asks the policy again, which may start a
     * device, so call it once per thread.
     */
    readonly pick: (options?: {
      readonly actor?: string;
      /** The caller's own request identity; a retry with the same key gets the same device. */
      readonly requestKey?: string;
    }) => Effect.Effect<
      { readonly environmentId: EnvironmentId; readonly label: string },
      OsEnvironmentsError
    >;
    /**
     * The browser origins of T3's other units (their `web` endpoint), kept current while the OS
     * is on. A page T3 serves there (the base's) may call this environment directly. Trust lapses
     * when the OS has not confirmed the list for `ORIGIN_TRUST`.
     */
    readonly trustedOrigins: Pick<ReadonlySet<string>, "has">;
  }
>()("t3/os/OsEnvironments") {}

const DESCRIPTOR_TIMEOUT = Duration.seconds(3);
const ORIGIN_REFRESH = Duration.seconds(15);
const ORIGIN_TRUST = Duration.seconds(60);

const kernelFailure = (error: OsKernel.OsKernelError) =>
  new OsEnvironmentsError({
    message: `The OS answered ${error.action} with ${error.tag}: ${error.detail}`,
  });

const socketBaseUrl = (httpBaseUrl: string) => {
  const url = new URL(httpBaseUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
};

const decodeDescriptor = Schema.decodeUnknownEffect(ExecutionEnvironmentDescriptor);

const disabled = OsEnvironments.of({
  enabled: false,
  list: Effect.succeed([]),
  pick: Effect.fn("OsEnvironments.pick")(function* () {
    return yield* new OsEnvironmentsError({
      message: "This environment does not run on the Executor OS.",
    });
  }),
  trustedOrigins: { has: () => false },
});

const make = Effect.gen(function* () {
  const config = yield* OsKernel.osKernelConfig;
  if (!config.enabled) return disabled;
  const httpClient = yield* HttpClient.HttpClient;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  // The identity each address last answered with; an environment keeps its id across restarts.
  const identities = yield* Ref.make<
    ReadonlyMap<string, { readonly descriptor: ExecutionEnvironmentDescriptor }>
  >(new Map());
  const clock = yield* Clock.clockWith(Effect.succeed);
  let confirmedOrigins: { readonly origins: ReadonlySet<string>; readonly untilMs: number } = {
    origins: new Set(),
    untilMs: 0,
  };
  const trustedOrigins = {
    has: (origin: string) =>
      clock.currentTimeMillisUnsafe() < confirmedOrigins.untilMs &&
      confirmedOrigins.origins.has(origin),
  };

  const fetchDescriptor = Effect.fn("OsEnvironments.fetchDescriptor")(
    function* (httpBaseUrl: string) {
      const request = HttpClientRequest.get(
        new URL("/.well-known/t3/environment", httpBaseUrl).href,
      ).pipe(HttpClientRequest.setHeaders(OsUnits.originRequestHeaders(config)));
      const response = yield* httpClient.execute(request).pipe(OsUnits.refuseRedirects);
      if (response.status !== 200) return Option.none<ExecutionEnvironmentDescriptor>();
      const body = yield* response.json;
      return Option.some(yield* decodeDescriptor(body));
    },
    (effect, httpBaseUrl) =>
      effect.pipe(
        Effect.timeout(DESCRIPTOR_TIMEOUT),
        Effect.catch((cause) =>
          Effect.logDebug("An OS unit did not answer as a T3 environment.", {
            httpBaseUrl,
            cause,
          }).pipe(Effect.as(Option.none<ExecutionEnvironmentDescriptor>())),
        ),
      ),
  );

  const siblings = OsUnits.listSiblingUnits(config).pipe(
    Effect.mapError(kernelFailure),
    Effect.provideService(HttpClient.HttpClient, httpClient),
  );

  const rememberOrigins = (units: ReadonlyArray<OsUnits.OsUnitStatus>) =>
    Effect.sync(() => {
      confirmedOrigins = {
        origins: new Set(units.flatMap(OsUnits.t3WebOrigins)),
        untilMs: clock.currentTimeMillisUnsafe() + Duration.toMillis(ORIGIN_TRUST),
      };
    });

  const entryFor = Effect.fn("OsEnvironments.entryFor")(function* (unit: OsUnits.OsUnitStatus) {
    const webUrl = OsUnits.t3WebUrl(unit);
    if (Option.isNone(webUrl)) return Option.none<OsEnvironmentEntry>();
    const httpBaseUrl = webUrl.value;
    const ready = OsUnits.osUnitReady(unit);
    const answered = ready ? yield* fetchDescriptor(httpBaseUrl) : Option.none();
    if (Option.isSome(answered)) {
      yield* Ref.update(identities, (current) =>
        new Map(current).set(httpBaseUrl, { descriptor: answered.value }),
      );
    }
    const descriptor = Option.isSome(answered)
      ? answered.value
      : (yield* Ref.get(identities)).get(httpBaseUrl)?.descriptor;
    if (descriptor === undefined) return Option.none<OsEnvironmentEntry>();
    return Option.some<OsEnvironmentEntry>({
      environmentId: descriptor.environmentId,
      label: descriptor.label,
      httpBaseUrl,
      wsBaseUrl: socketBaseUrl(httpBaseUrl),
      device: unit.device ?? "",
      ready: Option.isSome(answered),
      capabilities: descriptor.capabilities,
    });
  });

  const listFrom = Effect.fn("OsEnvironments.listFrom")(function* (
    units: ReadonlyArray<OsUnits.OsUnitStatus>,
  ) {
    const own = (yield* environment.getDescriptor).environmentId;
    const entries = yield* Effect.forEach(units, entryFor, { concurrency: "unbounded" });
    const seen = new Set<EnvironmentId>([own]);
    return entries.flatMap((entry) => {
      if (Option.isNone(entry) || seen.has(entry.value.environmentId)) return [];
      seen.add(entry.value.environmentId);
      return [entry.value];
    });
  });

  const list = Effect.gen(function* () {
    const units = yield* siblings;
    yield* rememberOrigins(units);
    return yield* listFrom(units);
  }).pipe(Effect.withSpan("OsEnvironments.list"));

  const pick = Effect.fn("OsEnvironments.pick")(function* (options?: {
    readonly actor?: string;
    readonly requestKey?: string;
  }) {
    const device = yield* OsUnits.pickDevice(config, options).pipe(
      Effect.mapError(kernelFailure),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
    const own = yield* environment.getDescriptor;
    const units = (yield* siblings).filter(
      (unit) => unit.device === device && Option.isSome(OsUnits.t3WebUrl(unit)),
    );
    const unit = units.find(
      (candidate) => candidate.name === OsUnits.OS_WORKER_UNIT && OsUnits.osUnitReady(candidate),
    );
    if (unit === undefined) {
      // This instance is the worker the policy chose.
      if (
        Option.contains(config.device, device) &&
        Option.contains(config.unit, OsUnits.OS_WORKER_UNIT)
      ) {
        return { environmentId: own.environmentId, label: own.label };
      }
      const waiting = units.find((candidate) => candidate.name === OsUnits.OS_WORKER_UNIT);
      return yield* new OsEnvironmentsError({
        message:
          waiting === undefined
            ? `The OS placed this thread on ${device}, where T3 Code is not running.`
            : `The OS placed this thread on ${device}, where T3 Code is ${waiting.state}${waiting.reason === undefined ? "" : ` (${waiting.reason})`}. Try again when it is ready.`,
      });
    }
    const [entry] = yield* listFrom([unit]);
    if (entry === undefined || !entry.ready) {
      return yield* new OsEnvironmentsError({
        message: `The OS placed this thread on ${device}, but T3 Code there did not answer.`,
      });
    }
    return { environmentId: entry.environmentId, label: entry.label };
  });

  // Keeps the origins current for requests the browser makes to this environment.
  yield* siblings.pipe(
    Effect.flatMap(rememberOrigins),
    Effect.catch((error) =>
      Effect.logWarning("Could not list this app's other OS units.", { error: error.message }),
    ),
    Effect.repeat(Schedule.spaced(ORIGIN_REFRESH)),
    Effect.forkScoped,
  );

  return OsEnvironments.of({ enabled: true, list, pick, trustedOrigins });
});

export const layer = Layer.effect(OsEnvironments, make);
