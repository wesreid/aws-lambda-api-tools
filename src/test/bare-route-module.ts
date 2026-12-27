import type { MiddlewareChain, RouteSchema } from "../lib/types-and-interfaces";

/** A chain as an untyped caller could pass it: these suites test the handler, not validation. */
export type BareRouteModule = { routeChain: MiddlewareChain; routeSchema: RouteSchema };
