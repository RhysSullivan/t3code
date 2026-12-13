// oxlint-disable effecttsgo/node-builtin-import -- A stand-in kernel listens on a loopback socket.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { FetchHttpClient } from "effect/http";
import { expect } from "vite-plus/test";

import type { OsKernelConfig } from "./OsKernel.ts";
import { pickDevice } from "./OsUnits.ts";

it.effect("a retried Auto launch asks the kernel with the same call id", () =>
  Effect.gen(function* () {
    const callIds = yield* Effect.acquireRelease(
      Effect.promise(async () => {
        const seen: Array<unknown> = [];
        const server = NodeHttp.createServer((request, response) => {
          let body = "";
          request.on("data", (chunk: Buffer) => (body += chunk.toString()));
          request.on("end", () => {
            seen.push(JSON.parse(body).callId);
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify({ ok: true, value: { device: "worker-device" } }));
          });
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
        return { server, seen };
      }),
      ({ server }) =>
        Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
    );
    const config: OsKernelConfig = {
      enabled: true,
      trustProxy: false,
      unitToken: Option.none(),
      baseUrl: Option.some(
        `http://127.0.0.1:${(callIds.server.address() as NodeNet.AddressInfo).port}`,
      ),
      token: Option.some(Redacted.make("unit-token")),
      app: Option.some("t3code"),
      unit: Option.some("server"),
      device: Option.none(),
    };
    yield* pickDevice(config, { requestKey: "client:a\nlaunch-1" });
    yield* pickDevice(config, { requestKey: "client:a\nlaunch-1" });
    yield* pickDevice(config, { requestKey: "client:a\nlaunch-2" });
    const [first, retry, other] = callIds.seen;
    expect(retry).toBe(first);
    expect(other).not.toBe(first);
  }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer)),
);
