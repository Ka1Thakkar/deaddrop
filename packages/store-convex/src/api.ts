import type { DefaultFunctionArgs, FunctionReference, FunctionVisibility } from "convex/server";

/** The functions behind the store, as the app sees the component's and as a client sees the app's. */
export type StoreFunctions<Visibility extends FunctionVisibility, Extra extends DefaultFunctionArgs> = {
  put: FunctionReference<"mutation", Visibility, Extra & { key: string; bytes: ArrayBuffer }, null>;
  begin: FunctionReference<"mutation", Visibility, Extra, string>;
  append: FunctionReference<"mutation", Visibility, Extra & { object: string; index: number; bytes: ArrayBuffer }, null>;
  commit: FunctionReference<"mutation", Visibility, Extra & { object: string; key: string; size: number }, null>;
  remove: FunctionReference<"mutation", Visibility, Extra & { key: string }, null>;
  get: FunctionReference<"query", Visibility, Extra & { key: string }, null | { object: string; size: number; chunks: number; first: ArrayBuffer }>;
  chunk: FunctionReference<"query", Visibility, Extra & { object: string; index: number }, null | ArrayBuffer>;
  list: FunctionReference<"query", Visibility, Extra & { prefix: string; after?: string }, { keys: string[]; next: null | string }>;
  latest: FunctionReference<"query", Visibility, Extra, null | string>;
};
