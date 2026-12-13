// oxlint-disable effecttsgo/node-builtin-import -- A stand-in kernel listens on a loopback socket.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import { it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient } from "effect/http";
import { expect } from "vite-plus/test";

import { callAction, type OsKernelConfig } from "./OsKernel.ts";

/**
 * The kernel's `POST /v1/call`, answering each call with the next `CallResult` in `answers`
 * (the last one again once they run out). `hang` never answers; `received` completes on the
 * first request.
 */
const kernel = (answers: ReadonlyArray<unknown> | "hang") =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const calls: Array<Record<string, unknown>> = [];
      const received = Deferred.makeUnsafe<void>();
      const server = NodeHttp.createServer((request, response) => {
        let body = "";
        request.on("data", (chunk: Buffer) => (body += chunk.toString()));
        request.on("end", () => {
          expect(request.headers.authorization).toBe("Bearer unit-token");
          calls.push(JSON.parse(body));
          Deferred.doneUnsafe(received, Exit.void);
          if (answers === "hang") return;
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify(answers[Math.min(calls.length, answers.length) - 1]));
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const port = (server.address() as NodeNet.AddressInfo).port;
      const config: OsKernelConfig = {
        enabled: true,
        trustProxy: false,
        unitToken: Option.none(),
        baseUrl: Option.some(`http://127.0.0.1:${port}`),
        token: Option.some(Redacted.make("unit-token")),
        app: Option.none(),
        unit: Option.none(),
        device: Option.none(),
      };
      return { server, calls, config, received };
    }),
    ({ server }) =>
      Effect.promise(() => {
        server.closeAllConnections();
        return new Promise<void>((resolve) => server.close(() => resolve()));
      }),
  );

const Out = Schema.Struct({ device: Schema.String });

it.effect("follows a pending call to its result and reports kernel errors by tag", () =>
  Effect.gen(function* () {
    const ok = yield* kernel([{ pending: "p1" }, { ok: true, value: { device: "base-machine" } }]);
    const value = yield* callAction(ok.config, "devices.pick", { placement: {} }, Out, {
      actor: "thread-1",
      callId: "retry-key",
    });
    expect(value).toEqual({ device: "base-machine" });
    // A caller's own key reaches the kernel, so a retried request is answered from the first.
    expect(ok.calls[0]).toMatchObject({
      name: "devices.pick",
      actor: "thread-1",
      callId: "retry-key",
    });
    expect(ok.calls[1]).toMatchObject({ name: "actions.result", input: { id: "p1" } });

    // `actions.result`'s own output is a CallResult, so `/v1/call` may answer it nested.
    const nested = yield* kernel([
      { pending: "p1" },
      { ok: true, value: { pending: "p1" } },
      { ok: true, value: { ok: true, value: { device: "laptop" } } },
    ]);
    expect(yield* callAction(nested.config, "devices.pick", {}, Out)).toEqual({ device: "laptop" });
    expect(nested.calls.map((call) => call.name)).toEqual([
      "devices.pick",
      "actions.result",
      "actions.result",
    ]);
    const nestedFailure = yield* kernel([
      { pending: "p1" },
      { ok: true, value: { ok: false, error: { tag: "device_offline", detail: "mac" } } },
    ]);
    expect(
      yield* callAction(nestedFailure.config, "devices.pick", {}, Out).pipe(Effect.flip),
    ).toMatchObject({ tag: "device_offline", detail: "mac" });

    const failed = yield* kernel([{ ok: false, error: { tag: "device_offline", detail: "mac" } }]);
    const error = yield* callAction(failed.config, "accounts.cdp", {}, Out).pipe(Effect.flip);
    expect(error).toMatchObject({ action: "accounts.cdp", tag: "device_offline", detail: "mac" });
  }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer)),
);

it.effect("gives up on a kernel that does not answer, and on a call that stays pending", () =>
  Effect.gen(function* () {
    const silent = yield* kernel("hang");
    const hung = yield* callAction(silent.config, "devices.pick", {}, Out).pipe(
      Effect.flip,
      Effect.forkChild,
    );
    yield* Deferred.await(silent.received);
    yield* TestClock.adjust("30 seconds");
    expect(yield* Fiber.join(hung)).toMatchObject({ action: "devices.pick", tag: "timeout" });

    const stuck = yield* kernel([{ pending: "p1" }]);
    const waiting = yield* callAction(stuck.config, "devices.pick", {}, Out, {
      requestTimeout: "5 minutes",
      timeout: "1 minute",
    }).pipe(Effect.flip, Effect.forkChild);
    yield* Deferred.await(stuck.received);
    yield* TestClock.adjust("1 minute");
    expect(yield* Fiber.join(waiting)).toMatchObject({ tag: "timeout" });
  }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer)),
);
