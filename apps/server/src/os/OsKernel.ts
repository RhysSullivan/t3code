/**
 * Every assumption this fork makes about the Executor OS kernel's wire shape
 * (unit env, forwarded headers, caller, action calls), as frozen in the OS kernel's names and
 * model. A kernel contract change should be an edit in this folder only.
 */
import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/http";

export const OS_CALLER_HEADER = "x-os-caller";
export const OS_UNIT_TOKEN_HEADER = "x-os-unit-token";
/** A device forwarder's credential; the base removes it before forwarding. */
export const OS_FORWARDER_HEADER = "x-os-forwarder";
/** Free text the kernel records as the actor of a call. */
export const OS_ACTOR_HEADER = "x-os-actor";
/** Every request header that is the kernel's, not the app's. */
export const OS_KERNEL_HEADERS = [
  OS_CALLER_HEADER,
  OS_UNIT_TOKEN_HEADER,
  OS_FORWARDER_HEADER,
  OS_ACTOR_HEADER,
] as const;

const actor = { actor: Schema.optional(Schema.String) };
export const OsPrincipal = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("device"), device: Schema.String, ...actor }),
  Schema.Struct({
    kind: Schema.Literal("unit"),
    app: Schema.String,
    unit: Schema.String,
    device: Schema.String,
    ...actor,
  }),
  Schema.Struct({ kind: Schema.Literal("base"), ...actor }),
]);
export type OsPrincipal = typeof OsPrincipal.Type;

/** The `X-Os-Caller` header's value: the caller as JSON. */
export const decodeOsCaller: (header: string) => Option.Option<OsPrincipal> = Schema.decodeOption(
  Schema.fromJsonString(OsPrincipal),
);

export interface OsKernelConfig {
  /** `T3CODE_OS=1`: the server runs as a unit of the OS. */
  readonly enabled: boolean;
  /** `T3CODE_TRUST_PROXY=1`: requests the kernel forwarded are sessions. */
  readonly trustProxy: boolean;
  /** `OS_UNIT_TOKEN`: the value the kernel also sends as `X-Os-Unit-Token`. */
  readonly unitToken: Option.Option<Redacted.Redacted<string>>;
  /** `OS_BASE_URL` and `OS_TOKEN`: where and as whom this unit calls actions. */
  readonly baseUrl: Option.Option<string>;
  readonly token: Option.Option<Redacted.Redacted<string>>;
  /** Where this unit landed: `OS_APP`, `OS_UNIT`, `OS_DEVICE`. */
  readonly app: Option.Option<string>;
  readonly unit: Option.Option<string>;
  readonly device: Option.Option<string>;
}

const flag = (name: string) => Config.Boolean(name).pipe(Config.withDefault(false));
const text = (name: string) => Config.String(name).pipe(Config.option);
const secret = (name: string) => Config.Redacted(name).pipe(Config.option);

export const osKernelConfig: Config.Config<OsKernelConfig> = Config.all({
  enabled: flag("T3CODE_OS"),
  trustProxy: flag("T3CODE_TRUST_PROXY"),
  unitToken: secret("OS_UNIT_TOKEN"),
  baseUrl: text("OS_BASE_URL"),
  token: secret("OS_TOKEN"),
  app: text("OS_APP"),
  unit: text("OS_UNIT"),
  device: text("OS_DEVICE"),
});

/** Where an action call goes when several instances offer it. */
export interface OsTarget {
  readonly unit?: string;
  readonly device?: string;
}

export class OsKernelError extends Schema.TaggedError<OsKernelError>()("OsKernelError", {
  action: Schema.String,
  tag: Schema.String,
  detail: Schema.String,
}) {}

// the OS kernel's model `CallResult`: the body of every `POST /v1/call` answer.
const CallResult = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), value: Schema.Unknown }),
  Schema.Struct({
    ok: Schema.Literal(false),
    error: Schema.Struct({ tag: Schema.String, detail: Schema.String }),
  }),
  Schema.Struct({ pending: Schema.String }),
]);
type CallResult = typeof CallResult.Type;
const decodeCallResult = Schema.decodeUnknownOption(CallResult);

/**
 * `actions.result` declares `CallResult` as its output, so through `POST /v1/call` the awaited
 * call's result arrives as the value of an `ok` answer. A kernel that answers it flat is read
 * the same way. An outer `{pending}` is the wait itself running long: the awaited call is
 * still pending under the id that was asked about.
 */
const awaitedResult = (answer: CallResult, id: string): CallResult => {
  if ("pending" in answer) return { pending: id };
  if (!answer.ok) return answer;
  return Option.getOrElse(decodeCallResult(answer.value), () => answer);
};

export interface CallActionOptions {
  readonly target?: OsTarget;
  readonly actor?: string;
  /**
   * The kernel's idempotency key (at most 128 characters, kept 24 hours). Pass one derived from
   * the caller's own request id when a retried request must not act twice; default: random.
   */
  readonly callId?: string;
  /** Longest one request to the kernel may take. The kernel answers `{pending}` before it. */
  readonly requestTimeout?: Duration.Input;
  /** Longest the whole call may take, following `{pending}` included. */
  readonly timeout?: Duration.Input;
}

const DEFAULT_REQUEST_TIMEOUT = Duration.seconds(30);
const DEFAULT_TIMEOUT = Duration.minutes(2);
// How much sooner than the request deadline the kernel is asked to answer `{pending}`.
const PENDING_MARGIN_MS = 5_000;

/**
 * Call a kernel or app action: `POST <OS_BASE_URL>/v1/call`, then `actions.result` while the
 * answer is `{pending}`. One `callId` per call, so a retried mutating call runs once.
 * `actor` is free text the kernel records with the call (T3 sends a thread id).
 * Every request and the call as a whole have a deadline; passing one is the `timeout` tag.
 */
export const callAction = Effect.fn("OsKernel.callAction")(function* <A, I>(
  config: OsKernelConfig,
  action: string,
  input: unknown,
  output: Schema.Codec<A, I>,
  options: CallActionOptions = {},
) {
  const fail = (tag: string, detail: string) =>
    Effect.fail(new OsKernelError({ action, tag, detail }));
  if (Option.isNone(config.baseUrl) || Option.isNone(config.token)) {
    return yield* fail("not_configured", "OS_BASE_URL and OS_TOKEN are not set");
  }
  const callUrl = new URL("/v1/call", config.baseUrl.value).href;
  const token = Redacted.value(config.token.value);
  const client = yield* HttpClient.HttpClient;
  const requestTimeout = Duration.fromInputUnsafe(
    options.requestTimeout ?? DEFAULT_REQUEST_TIMEOUT,
  );
  const timeout = Duration.fromInputUnsafe(options.timeout ?? DEFAULT_TIMEOUT);
  const waitMs = Math.max(0, Duration.toMillis(requestTimeout) - PENDING_MARGIN_MS);
  // Unique, not secret: the kernel keys idempotency on it for 24 hours.
  const callId =
    options.callId ??
    (yield* Effect.all(Array.from({ length: 4 }, () => Random.nextIntBetween(0, 0xffffffff))))
      .map((part) => part.toString(16).padStart(8, "0"))
      .join("");
  const post = (body: Record<string, unknown>) =>
    client
      .execute(
        HttpClientRequest.post(callUrl).pipe(
          HttpClientRequest.bearerToken(token),
          HttpClientRequest.bodyJsonUnsafe(body),
        ),
      )
      .pipe(
        Effect.flatMap((response) => response.json),
        Effect.catch((cause) => fail("unreachable", String(cause))),
        Effect.timeoutOrElse({
          duration: requestTimeout,
          orElse: () =>
            fail("timeout", `the kernel did not answer within ${Duration.format(requestTimeout)}`),
        }),
        Effect.flatMap((body) => {
          const result = decodeCallResult(body);
          return Option.isSome(result)
            ? Effect.succeed(result.value)
            : fail("bad_output", "not a CallResult");
        }),
      );
  const run = Effect.gen(function* () {
    let result = yield* post({
      name: action,
      input,
      callId,
      waitMs,
      ...(options.target === undefined ? {} : { target: options.target }),
      ...(options.actor === undefined ? {} : { actor: options.actor }),
    });
    while ("pending" in result) {
      const id = result.pending;
      result = awaitedResult(
        yield* post({ name: "actions.result", input: { id, waitMs }, waitMs }),
        id,
      );
    }
    return result;
  });
  const result = yield* run.pipe(
    Effect.timeoutOrElse({
      duration: timeout,
      orElse: () => fail("timeout", `no result within ${Duration.format(timeout)}`),
    }),
  );
  if (!result.ok) return yield* fail(result.error.tag, result.error.detail);
  return yield* Schema.decodeUnknownEffect(output)(result.value).pipe(
    Effect.catch((cause) => fail("bad_output", String(cause))),
  );
});
