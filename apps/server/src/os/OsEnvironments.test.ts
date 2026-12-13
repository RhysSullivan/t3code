import { NodeHttpServer } from "@effect/platform-node";
import { EnvironmentId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as OsEnvironments from "./OsEnvironments.ts";

const OS_TOKEN = "base-os-token";

const descriptor = (environmentId: string, label: string) => ({
  environmentId,
  label,
  platform: { os: "linux", arch: "x64" },
  serverVersion: "0.0.0-test",
  capabilities: { repositoryIdentity: true },
});

/** A bare HTTP server on a socket of its own, answering with `handle`. */
const serveRaw = <E, R>(
  handle: (
    request: HttpServerRequest.HttpServerRequest,
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) =>
  Layer.build(Layer.fresh(NodeHttpServer.layerTest)).pipe(
    Effect.flatMap((server) =>
      Effect.gen(function* () {
        yield* HttpServer.serve(Effect.flatMap(HttpServerRequest.HttpServerRequest, handle)).pipe(
          Layer.build,
        );
        const address = (yield* HttpServer.HttpServer).address;
        if (address._tag === "UnixPathAddress") return yield* Effect.die("expected a TCP address");
        return `http://127.0.0.1:${address.port}`;
      }).pipe(Effect.provideContext(server)),
    ),
  );

const unit = (name: string, fields: Record<string, unknown>) => ({
  app: "t3code",
  name,
  device: `${name}-device`,
  state: "ready",
  serving: { n: 1, state: "ready", treeRev: "r1", specHash: "h1", ports: {} },
  ...fields,
});

/** The base's T3 environment, listing its kernel's units of this app. */
const makeBase = (units: ReadonlyArray<unknown>) =>
  Effect.gen(function* () {
    const kernel = yield* serveRaw(() =>
      Effect.succeed(HttpServerResponse.jsonUnsafe({ ok: true, value: { units } })),
    );
    return yield* OsEnvironments.OsEnvironments.pipe(
      Effect.provide(
        OsEnvironments.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              FetchHttpClient.layer,
              Layer.succeed(
                ServerEnvironment.ServerEnvironment,
                ServerEnvironment.ServerEnvironment.of({
                  getEnvironmentId: Effect.succeed(EnvironmentId.make("env-base")),
                  getDescriptor: Effect.succeed(descriptor("env-base", "Base") as never),
                }),
              ),
              ConfigProvider.layer(
                ConfigProvider.fromEnv({
                  env: {
                    T3CODE_OS: "1",
                    OS_BASE_URL: kernel,
                    OS_TOKEN,
                    OS_APP: "t3code",
                    OS_UNIT: "server",
                    OS_DEVICE: "base-device",
                  },
                }),
              ),
            ),
          ),
        ),
      ),
    );
  });

it.effect(
  "lists T3's workers at their web endpoint while a generation serves, and never sends the OS token on through a redirect",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const workerA = yield* serveRaw((request) =>
          Effect.succeed(
            request.url.startsWith("/.well-known/t3/environment")
              ? HttpServerResponse.jsonUnsafe(descriptor("env-a", "Worker A"))
              : HttpServerResponse.empty({ status: 404 }),
          ),
        );
        const received = yield* Ref.make<ReadonlyArray<string | undefined>>([]);
        const elsewhere = yield* serveRaw((request) =>
          Ref.update(received, (seen) => [...seen, request.headers["x-os-forwarder"]]).pipe(
            Effect.as(HttpServerResponse.jsonUnsafe(descriptor("env-elsewhere", "Elsewhere"))),
          ),
        );
        const redirecting = yield* serveRaw((request) =>
          Effect.succeed(
            HttpServerResponse.empty({
              status: 302,
              headers: { location: `${elsewhere}${request.url}` },
            }),
          ),
        );
        const base = yield* makeBase([
          // An update that failed leaves the serving generation up.
          unit("worker", {
            state: "failed",
            reason: "no_build: linux-arm64",
            candidate: { n: 2, state: "failed", treeRev: "r2", specHash: "h2", ports: {} },
            urls: { web: workerA },
          }),
          unit("worker", { device: "redirecting-device", urls: { web: redirecting } }),
        ]);

        const listed = yield* base.list;
        expect(yield* Ref.get(received)).toEqual([]);
        expect(listed.map(({ environmentId, ready }) => ({ environmentId, ready }))).toEqual([
          { environmentId: "env-a", ready: true },
        ]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "lets only the pages of T3's own units call it with credentials, while the OS confirms them",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const base = yield* makeBase([
          unit("worker", {
            urls: { web: "http://worker.localhost:7001", metrics: "http://metrics.localhost:7002" },
            originUrls: { web: "https://worker.os.example" },
          }),
          // A TCP endpoint's address has the opaque origin "null".
          unit("worker", { device: "tcp-device", urls: { web: "tcp://127.0.0.1:7003" } }),
          unit("db", { urls: { web: "http://db.localhost:7004" } }),
        ]);
        yield* base.list;
        expect(
          [
            "http://worker.localhost:7001",
            "https://worker.os.example",
            "http://metrics.localhost:7002",
            "null",
            "http://db.localhost:7004",
          ].filter((origin) => base.trustedOrigins.has(origin)),
        ).toEqual(["http://worker.localhost:7001", "https://worker.os.example"]);

        // Nothing refreshes the list here, so the trust lapses as when the OS stops answering.
        yield* TestClock.adjust("61 seconds");
        expect(base.trustedOrigins.has("http://worker.localhost:7001")).toBe(false);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
