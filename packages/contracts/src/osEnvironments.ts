import * as Schema from "effect/Schema";

import { EnvironmentId } from "./baseSchemas.ts";

/**
 * Executor OS fork. When a server runs as a unit of the OS (`T3CODE_OS=1`), its
 * other machines are the app's other units, which the OS lists and reaches. A
 * client of that server connects to each at its own origin, as it does to the
 * server itself, with no pairing.
 */
export const OsEnvironment = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  /** The origin the OS serves this environment at, for HTTP and its socket. */
  httpBaseUrl: Schema.String,
  wsBaseUrl: Schema.String,
  /** The OS device it runs on. */
  device: Schema.String,
  /** Whether the OS reports it ready now. */
  ready: Schema.Boolean,
});
export type OsEnvironment = typeof OsEnvironment.Type;

export const OsEnvironmentsResult = Schema.Struct({
  environments: Schema.Array(OsEnvironment),
});
export type OsEnvironmentsResult = typeof OsEnvironmentsResult.Type;

/** Where the OS placement policy puts the next thread: this environment or one of `environments`. */
export const OsEnvironmentPickResult = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
});
export type OsEnvironmentPickResult = typeof OsEnvironmentPickResult.Type;

/** `GET`: `OsEnvironmentsResult`. Needs a session that may read threads. */
export const OS_ENVIRONMENTS_PATH = "/api/os/environments";
/** `POST`: `OsEnvironmentPickResult`. Each call asks the OS policy again; it may start a machine. */
export const OS_ENVIRONMENT_PICK_PATH = "/api/os/environments/pick";

/**
 * The environment id an agent passes to let the OS placement policy choose the
 * machine ("Auto"), where a tool takes a linked environment.
 */
export const OS_AUTO_ENVIRONMENT_ID = EnvironmentId.make("auto");
