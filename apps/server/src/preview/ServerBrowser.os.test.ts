// oxlint-disable effecttsgo/node-builtin-import -- A real browser and a stand-in kernel listen on loopback sockets.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  EnvironmentId,
  PreviewTabId,
  ProviderInstanceId,
  ThreadId,
  type PreviewAutomationStatus,
} from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { chromium } from "playwright-core";
import { expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Broker from "../mcp/PreviewAutomationBroker.ts";
import * as DesktopChannel from "./DesktopBrowserChannel.ts";
import * as Manager from "./Manager.ts";
import * as PreviewAgentActivity from "./PreviewAgentActivity.ts";
import * as PreviewBrowser from "./PreviewBrowser.ts";
import * as ServerBrowser from "./ServerBrowser.ts";

const scope = {
  environmentId: EnvironmentId.make("os-browser-environment"),
  thread: {
    threadId: ThreadId.make("os-browser-thread"),
    providerSessionId: "agent-a",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  requestNamespace: "os-browser-test",
  capabilities: new Set(["preview"] as const),
  issuedAt: 1,
};

const listen = (server: NodeHttp.Server | NodeNet.Server) =>
  new Promise<number>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve((server.address() as NodeNet.AddressInfo).port)),
  );

/** A site to browse, and the kernel's `POST /v1/call`, answering `accounts.cdp` with `answer`. */
const kernelAndSite = Effect.acquireRelease(
  Effect.promise(async () => {
    const calls: Array<{ readonly name: string; readonly input: unknown }> = [];
    const state = { answer: { status: 200, body: {} as unknown } };
    const server = NodeHttp.createServer((request, response) => {
      if (request.method === "POST" && request.url === "/v1/call") {
        let body = "";
        request.on("data", (chunk: Buffer) => (body += chunk.toString()));
        request.on("end", () => {
          expect(request.headers.authorization).toBe("Bearer unit-token");
          calls.push(JSON.parse(body));
          response.writeHead(state.answer.status, { "content-type": "application/json" });
          response.end(JSON.stringify(state.answer.body));
        });
        return;
      }
      const title = request.url === "/second" ? "Second page" : "Some page";
      response.writeHead(200, { "content-type": "text/html" });
      response.end(`<title>${title}</title><h1>${title}</h1>`);
    });
    const origin = `http://127.0.0.1:${await listen(server)}`;
    return { server, origin, calls, state };
  }),
  ({ server }) =>
    Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
);

/** Someone's own browser, already running with a tab of theirs open. */
const ownBrowser = (origin: string) =>
  Effect.gen(function* () {
    const probe = NodeNet.createServer();
    const port = yield* Effect.promise(() => listen(probe));
    yield* Effect.promise(() => new Promise<void>((resolve) => probe.close(() => resolve())));
    const browser = yield* Effect.acquireRelease(
      Effect.promise(() =>
        chromium.launch({
          headless: true,
          // The person prefers dark pages, which attaching must not override.
          args: [
            `--remote-debugging-port=${port}`,
            "--force-dark-mode",
            "--blink-settings=preferredColorScheme=0",
          ],
        }),
      ),
      (launched) => Effect.promise(() => launched.close()),
    );
    // The person's own view of their browser: a second CDP client, as their window would be.
    const person = yield* Effect.acquireRelease(
      Effect.promise(() =>
        chromium.connectOverCDP(`http://127.0.0.1:${port}`, { noDefaults: true }),
      ),
      (connected) => Effect.promise(() => connected.close()),
    );
    const personContext = person.contexts()[0]!;
    const theirTab = yield* Effect.promise(() => personContext.newPage());
    yield* Effect.promise(() => theirTab.goto(`${origin}/theirs`));
    const { webSocketDebuggerUrl } = yield* Effect.promise(
      () =>
        new Promise<{ webSocketDebuggerUrl: string }>((resolve, reject) =>
          NodeHttp.get(`http://127.0.0.1:${port}/json/version`, (response) => {
            let body = "";
            response.on("data", (chunk: Buffer) => (body += chunk.toString()));
            response.on("end", () => resolve(JSON.parse(body)));
          }).on("error", reject),
        ),
    );
    return { browser, personContext, theirTab, wsUrl: webSocketDebuggerUrl };
  });

const layerFor = (baseUrl: string) =>
  ServerBrowser.layer.pipe(
    Layer.provide(DesktopChannel.layer),
    Layer.provideMerge(
      Layer.mergeAll(
        Broker.layer,
        Manager.layer,
        PreviewAgentActivity.layer,
        Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(scope.environmentId),
          getDescriptor: Effect.die("unused descriptor"),
        }),
        Layer.succeed(PreviewBrowser.PreviewBrowser, {
          executable: Effect.die("under the OS nothing is launched"),
          installed: Effect.die("under the OS nothing is launched"),
        }),
      ),
    ),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-os-browser-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnv({
          env: {
            T3CODE_OS: "1",
            OS_BASE_URL: baseUrl,
            OS_TOKEN: "unit-token",
            OS_DEVICE: "this-device",
          },
        }),
      ),
    ),
  );

it.live(
  "under the OS, preview tools drive the account's own browser and closing leaves it running",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const kernel = yield* kernelAndSite;
        const own = yield* ownBrowser(kernel.origin);

        const { leftTabClosed } = yield* Effect.gen(function* () {
          const broker = yield* Broker.PreviewAutomationBroker;
          yield* ServerBrowser.ServerBrowser;
          yield* Effect.yieldNow;
          const open = broker.invoke<PreviewAutomationStatus>({
            scope,
            operation: "open",
            input: { url: `${kernel.origin}/first`, reuseExistingTab: false, show: false },
          });

          // No local browser stands in when the account's browser is unavailable.
          kernel.state.answer = {
            status: 200,
            body: { ok: false, error: { tag: "device_offline", detail: "this-device is offline" } },
          };
          const failed = yield* Effect.flip(open);
          expect(failed.message).toContain('account "default"');
          expect(failed.message).toContain("device_offline");

          kernel.state.answer = { status: 200, body: { ok: true, value: { wsUrl: own.wsUrl } } };
          const tabId = PreviewTabId.make((yield* open).tabId!);
          expect(kernel.calls.map(({ name, input }) => ({ name, input }))).toEqual([
            { name: "accounts.cdp", input: { name: "default", device: "this-device" } },
            { name: "accounts.cdp", input: { name: "default", device: "this-device" } },
          ]);
          const ourTab = own.personContext.pages().find((page) => page !== own.theirTab)!;
          expect(ourTab.url()).toBe(`${kernel.origin}/first`);
          // Attaching leaves the person's own tabs as they were.
          expect(
            yield* Effect.promise(() =>
              own.theirTab.evaluate<boolean>(`matchMedia("(prefers-color-scheme: dark)").matches`),
            ),
          ).toBe(true);

          yield* broker.invoke({
            scope,
            tabId,
            operation: "navigate",
            input: { url: `${kernel.origin}/second` },
          });
          expect(ourTab.url()).toBe(`${kernel.origin}/second`);
          const snapshot = yield* broker.invoke({ scope, tabId, operation: "snapshot", input: {} });
          expect(JSON.stringify(snapshot)).toContain("Second page");

          const ourTabClosed = ourTab.waitForEvent("close");
          yield* broker.invoke({ scope, tabId, operation: "close", input: {} });
          yield* Effect.promise(() => ourTabClosed);

          // A tab left open when the server stops is closed with it, and only that tab.
          const left = yield* broker.invoke<PreviewAutomationStatus>({
            scope,
            operation: "open",
            input: { url: `${kernel.origin}/left`, reuseExistingTab: false, show: false },
          });
          expect(left.tabId).not.toBeNull();
          const leftTab = own.personContext.pages().find((page) => page !== own.theirTab)!;
          return { leftTabClosed: leftTab.waitForEvent("close") };
        }).pipe(Effect.scoped, Effect.provide(layerFor(kernel.origin)));
        yield* Effect.promise(() => leftTabClosed);

        expect(own.browser.isConnected()).toBe(true);
        expect(own.personContext.pages()).toEqual([own.theirTab]);
        expect(own.theirTab.url()).toBe(`${kernel.origin}/theirs`);
      }),
    ),
);
