import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  OS_ENVIRONMENT_PICK_PATH,
  OS_ENVIRONMENTS_PATH,
  type OsEnvironmentsResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServerResponse } from "effect/http";

import { authenticateRawRouteWithScope } from "../http.ts";
import * as OsEnvironments from "./OsEnvironments.ts";

const notOnOs = HttpServerResponse.empty({ status: 404 });

const failed = (error: OsEnvironments.OsEnvironmentsError) =>
  HttpServerResponse.jsonUnsafe({ error: { message: error.message } }, { status: 503 });

/** Executor OS fork: the machines a client of this environment connects to, from the OS. */
const listRoute = HttpRouter.add(
  "GET",
  OS_ENVIRONMENTS_PATH,
  Effect.gen(function* () {
    const environments = yield* OsEnvironments.OsEnvironments;
    if (!environments.enabled) return notOnOs;
    yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
    return yield* environments.list.pipe(
      Effect.map((entries) =>
        HttpServerResponse.jsonUnsafe({
          environments: entries.map(({ capabilities: _, ...entry }) => entry),
        } satisfies OsEnvironmentsResult),
      ),
      Effect.catchTags({ OsEnvironmentsError: (error) => Effect.succeed(failed(error)) }),
    );
  }),
);

/** Executor OS fork: "Auto", where the OS placement policy puts the next thread. */
const pickRoute = HttpRouter.add(
  "POST",
  OS_ENVIRONMENT_PICK_PATH,
  Effect.gen(function* () {
    const environments = yield* OsEnvironments.OsEnvironments;
    if (!environments.enabled) return notOnOs;
    yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);
    return yield* environments.pick().pipe(
      Effect.map((picked) => HttpServerResponse.jsonUnsafe(picked)),
      Effect.catchTags({ OsEnvironmentsError: (error) => Effect.succeed(failed(error)) }),
    );
  }),
);

export const layerRoutes = Layer.mergeAll(listRoute, pickRoute);
