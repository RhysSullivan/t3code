// The os-mcp patch's part of the kernel's shape: the OS's MCP endpoint as a thread sees it.
import * as Option from "effect/Option";

import type { OsKernelConfig } from "./OsKernel.ts";

/** The name T3 gives the OS's MCP server among a thread's servers. */
export const OS_MCP_SERVER_NAME = "os";
/** The caller's `actor` on an MCP request. Not yet confirmed by the kernel. */
export const OS_ACTOR_HEADER = "X-Os-Actor";

/**
 * The MCP server every thread gets under the OS: the base's `/mcp` with this unit's token, and
 * `actor` (T3 passes a reference its sessions expand to their thread id). Values are `${NAME}`
 * references T3 expands when a session starts, so the token never reaches settings or clients.
 */
export const osMcpServer = (
  config: OsKernelConfig,
  actor: string,
): Option.Option<{
  readonly url: string;
  readonly headers: ReadonlyArray<{ readonly name: string; readonly value: string }>;
}> =>
  !config.enabled || Option.isNone(config.baseUrl) || Option.isNone(config.token)
    ? Option.none()
    : Option.some({
        // Moves to the gateway app's address once the kernel freezes it.
        url: new URL("/mcp", config.baseUrl.value).href,
        headers: [
          { name: "Authorization", value: "Bearer ${OS_TOKEN}" },
          { name: OS_ACTOR_HEADER, value: actor },
        ],
      });
