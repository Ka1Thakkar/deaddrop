import { convexTest } from "convex-test";
import { componentsGeneric, defineSchema, makeFunctionReference, queryGeneric, type FunctionReference } from "convex/server";
import { ConvexError, convexToJson, jsonToConvex, type JSONValue } from "convex/values";
import type { ConvexClient } from "convex/browser";
import { deaddropFunctions, type DeaddropComponent } from "@deaddrop-sync/store-convex/server";
import schema from "../src/component/schema.ts";

const inspect = {
  count: queryGeneric({
    args: {},
    handler: async (ctx) => ({
      objects: (await ctx.db.query("objects").collect()).length,
      chunks: (await ctx.db.query("chunks").collect()).length,
    }),
  }),
};

type Subscription = { last: string | undefined; run: () => Promise<unknown>; callback: (value: unknown) => void };

/**
 * A Convex deployment in this process: the real component and functions on
 * `convex-test`, Convex's own mock backend. `fetch` speaks the HTTP API, so
 * the store's real client and its encoding are used. Only the WebSocket
 * behind `watch` is imitated, by running each subscribed query again after
 * every mutation.
 */
export function startDeployment() {
  const components = componentsGeneric() as unknown as { deaddrop: DeaddropComponent };
  // convex-test finds the root of the functions folder by its _generated directory.
  const generated = async () => ({});
  const backend = convexTest({
    schema: defineSchema({}),
    modules: { "./_generated/api.ts": generated, "./deaddrop.ts": async () => deaddropFunctions(components.deaddrop) },
    transactionLimits: true,
  });
  backend.registerComponent("deaddrop", schema, { "./_generated/api.ts": generated, "./objects.ts": () => import("../src/component/objects.ts"), "./inspect.ts": async () => inspect });

  const subscriptions = new Set<Subscription>();
  const refresh = async (subscription: Subscription) => {
    const value = await subscription.run();
    const encoded = JSON.stringify(value);
    if (encoded === subscription.last || !subscriptions.has(subscription)) return;
    subscription.last = encoded;
    subscription.callback(value);
  };
  const failures: (Response | Error)[] = [];
  /** Names of the functions called, in order. */
  const calls: string[] = [];
  /** Runs before each call is handled. */
  const hooks: { before?: (path: string) => Promise<void> } = {};

  const call = async (kind: string, path: string, args: Record<string, JSONValue>) => {
    const decoded = jsonToConvex(args) as Record<string, never>;
    return kind === "query"
      ? backend.query(makeFunctionReference<"query">(path), decoded)
      : backend.mutation(makeFunctionReference<"mutation">(path), decoded);
  };

  const fetch = (async (input: string, init: RequestInit) => {
    const failure = failures.shift();
    if (failure instanceof Error) throw failure;
    if (failure) return failure;
    const kind = /\/api\/(query|mutation)$/.exec(input)![1]!;
    const { path, args } = JSON.parse(init.body as string) as { path: string; args: [Record<string, JSONValue>] };
    calls.push(path);
    await hooks.before?.(path);
    try {
      const value = convexToJson((await call(kind, path, args[0])) ?? null);
      if (kind === "mutation") await Promise.all([...subscriptions].map(refresh));
      return Response.json({ status: "success", value, logLines: [] });
    } catch (error) {
      // Convex sends clients the data of a ConvexError, and hides anything else.
      const data = error instanceof ConvexError ? (typeof error.data === "string" ? JSON.parse(error.data) : error.data) as JSONValue : undefined;
      return Response.json({ status: "error", errorMessage: "Server Error", ...(data === undefined ? {} : { errorData: data }) }, { status: 560 });
    }
  }) as typeof globalThis.fetch;

  const connect = () => ({
    onUpdate(query: never, args: never, callback: (value: never) => void) {
      const subscription: Subscription = { last: undefined, run: () => backend.query(query as FunctionReference<"query">, args), callback: callback as (value: unknown) => void };
      subscriptions.add(subscription);
      void refresh(subscription).catch(() => {});
      return () => { subscriptions.delete(subscription); };
    },
    close: async () => {},
  }) as unknown as Pick<ConvexClient, "onUpdate" | "close">;

  return {
    fetch, connect, calls, hooks, subscriptions, backend,
    failNext: (failure: Response | Error) => { failures.push(failure); },
    /** How many files and chunks the component's tables hold. */
    count: (): Promise<{ objects: number; chunks: number }> =>
      backend.query((components.deaddrop as unknown as { inspect: { count: FunctionReference<"query", "internal"> } }).inspect.count, {}),
  };
}
