import {
  APIGatewayEvent,
  APIGatewayProxyEvent,
  APIGatewayProxyEventV2,
} from "aws-lambda";
import { CustomError } from "./custom-error";
import {
  RouteConfig,
  ConfigRouteEntry,
  ErrorBodyInput,
  InputValidationConfig,
  RouteArguments,
  RouteModule,
  SecurityConfig,
} from "./types-and-interfaces";
import { authorizeRoute } from "./authorization-helper";
import { withInputValidation } from "./input-validation";
import {
  loadSecurityConfig,
  generateCorsHeaders,
  generateJwtRotationHeaders
} from "./security-config-loader";
import {
  safeEventForLog,
  redactBody,
  requestSummary,
} from "./log-redaction";

/**
 * Is verbose request logging enabled?
 *
 * Explicit config wins; otherwise an environment variable, so an operator can
 * turn it on for one environment without shipping code. Defaults to OFF — this
 * logging used to be unconditional and wrote a live Bearer token to CloudWatch on
 * every request.
 *
 * Enabling debug never disables redaction; see ./log-redaction.
 */
const isDebugLoggingEnabled = (config: RouteConfig): boolean => {
  if (config.logging?.debug !== undefined) return config.logging.debug;

  const flag = (process.env.LAMBDA_API_TOOLS_DEBUG ?? "").toLowerCase();
  if (["1", "true", "yes", "on"].includes(flag)) return true;

  const level = (process.env.LOG_LEVEL ?? "").toLowerCase();
  return level === "debug" || level === "trace";
};

const getRouteConfigEntry = (
  config: RouteConfig,
  method: string,
  path: string
) =>
  config.routes.find(
    (r) =>
      r.path.toLowerCase() === path.toLowerCase() &&
      r.method.toLowerCase() === method.toLowerCase()
  ) as ConfigRouteEntry;

const shouldAuthorizeRoute = (
  routesConfig: RouteConfig,
  routeConfigEntry: ConfigRouteEntry | undefined
) =>
  routeConfigEntry != null &&
  ((routesConfig.authorizeAllRoutes &&
    routeConfigEntry.authorizeRoute !== false) ||
  routeConfigEntry.authorizeRoute === true);

export const getRouteModule = (
  config: RouteConfig,
  method: string,
  path: string,
  availableRouteModules: { [key: string]: any },
  debug = false
): RouteModule => {
  const routeEntry = getRouteConfigEntry(config, method, path);
  let routeModule = null;
  // Route config is not sensitive, but logging it on every request to every route
  // is pure volume. Debug-only.
  if (debug) console.log(`route entry: ${JSON.stringify(routeEntry)}`);
  if (routeEntry) {
    const matchingRouteModuleMapKey = Object.keys(availableRouteModules).find(
      (k: string) => routeEntry.handlerPath.endsWith(k)
    );
    // routeModule = availableRouteModules[routeEntry.handlerPath.split('/').reverse()[0]];
    routeModule = validated(config, routeEntry.handlerPath, availableRouteModules[matchingRouteModuleMapKey!]);
  }
  return routeModule;
};

/** Each module once per config: its chain is built on the route's first request, not on every one. */
const validatedModules = new WeakMap<InputValidationConfig, WeakMap<object, RouteModule>>();

function validated(config: RouteConfig, handlerPath: string, routeModule: any): any {
  const setting = config.inputValidation;
  if (!setting || !routeModule) return routeModule;
  let modules = validatedModules.get(setting);
  if (!modules) validatedModules.set(setting, (modules = new WeakMap()));
  if (!modules.has(routeModule)) modules.set(routeModule, withInputValidation(routeModule, handlerPath, setting));
  return modules.get(routeModule);
}

interface RouteEvent {
  routeKey: string;
  queryStringParameters: { [key: string]: string | undefined };
  pathParameters: { [key: string]: string | undefined };
  body: string | undefined | null;
  isBase64Encoded: boolean;
}

export const getRouteModuleResult = async (
  { routeChain }: RouteModule,
  incoming: RouteArguments
): Promise<any> => {
  let returnValue = incoming;
  for (const chainFn of routeChain) {
    returnValue = await chainFn(returnValue);
  }
  return returnValue;
};

function pathToRegex(path: string): string {
  // Convert route path to regex pattern.
  // Always work with a leading slash — callers normalize both sides.
  return path
    .replace(/\//g, "\\/") // Escape forward slashes
    .replace(/{([^}]+)}/g, "(?<$1>[^/]+)"); // Convert {param} to named capture groups
}

const v2ApiGatewayEvent = (event: APIGatewayProxyEventV2): RouteEvent => {
  return {
    routeKey: event.routeKey,
    queryStringParameters:
      event.queryStringParameters ??
      ({} as RouteEvent["queryStringParameters"]),
    pathParameters: event.pathParameters ?? {},
    body: event.body,
    isBase64Encoded: event.isBase64Encoded,
  };
};

const v1ApiGatewayEvent = (
  event: APIGatewayProxyEvent,
  config: RouteConfig
): RouteEvent => {
  const routeConfig = getRouteConfigByPath(
    event.path,
    event.httpMethod,
    config.routes
  );
  return {
    routeKey: `${event.httpMethod} ${routeConfig.path}`,
    queryStringParameters: event.queryStringParameters ?? {},
    pathParameters: routeConfig.params ?? {},
    body: event.body,
    isBase64Encoded: event.isBase64Encoded,
  };
};

export function getRouteConfigByPath(
  eventPath: string,
  method: string,
  configs: ConfigRouteEntry[]
): ConfigRouteEntry & { params?: { [key: string]: string } } {
  eventPath = eventPath.replace(/\?.*$/, ""); // strip query string

  // Collect all matching candidates with their specificity scores
  const candidates: Array<{
    config: ConfigRouteEntry;
    params: { [key: string]: string };
    staticSegments: number;
    totalSegments: number;
    index: number;
  }> = [];

  for (let i = 0; i < configs.length; i++) {
    const cfg = configs[i];
    if (!cfg) continue;

    if (cfg.method.toUpperCase() !== method.toUpperCase() && cfg.method !== "ANY") {
      continue;
    }

    // Normalize both paths: ensure leading slash, compare consistently
    const normalizedEvent = "/" + eventPath.replace(/^\//, "");
    const normalizedConfig = "/" + cfg.path.replace(/^\//, "");

    const pattern = pathToRegex(normalizedConfig);
    const regex = new RegExp(`^${pattern}$`);
    const match = regex.exec(normalizedEvent);

    if (match) {
      const params = match.groups || {};

      // Count specificity: static segments beat param segments
      const segments = normalizedConfig.split("/").filter(Boolean);
      const staticSegments = segments.filter((s) => !s.startsWith("{")).length;

      candidates.push({
        config: cfg,
        params,
        staticSegments,
        totalSegments: segments.length,
        index: i,
      });
    }
  }

  if (candidates.length === 0) {
    throw new CustomError(JSON.stringify({ message: "Not found" }), 404);
  }

  // Sort: most static segments first (most specific wins).
  // On tie: more total segments first. On tie: declaration order.
  candidates.sort((a, b) => {
    if (b.staticSegments !== a.staticSegments) return b.staticSegments - a.staticSegments;
    if (b.totalSegments !== a.totalSegments) return b.totalSegments - a.totalSegments;
    return a.index - b.index;
  });

  const winner = candidates[0]!;
  return { ...winner.config, params: winner.params };
}

/**
 * Shape a route handler's return value into an API Gateway response.
 *
 * One normalizer for both payload formats. The discriminator is the SHAPE
 * of the return value — does it carry a numeric `statusCode` — not its
 * status code. Using `statusCode !== 200` to mean "this is an explicit
 * envelope" is a category error: it makes a 200 envelope indistinguishable
 * from domain data, so it gets re-wrapped, the handler's headers are
 * dropped and the envelope itself is serialized into the body. That broke
 * every challenge-echo handshake (SmartRecruiters' `X-Hook-Secret`,
 * Slack's `url_verification`) and anything else needing header control on
 * a success: `Set-Cookie` on login, a non-JSON `Content-Type` for a CSV or
 * PDF, `Cache-Control`, rate-limit headers.
 *
 * Because every response now flows through here, the header precedence
 * chain and body serialization apply uniformly, rather than only in
 * whichever branch happened to implement them.
 */
export function finalizeApiGatewayResponse(
  retVal: any,
  ctx: {
    event: any;
    securityConfig: any;
    responseHeaders?: { [key: string]: string };
    routeData?: any;
  }
): any {
  // Only an explicit envelope may set status, headers, cookies or base64.
  // A domain object that happens to carry a `body` or `isBase64Encoded`
  // field is data: treating it as an envelope would mislabel a JSON
  // payload as base64 and hand API Gateway an undecodable response.
  const envelope: any =
    retVal !== null &&
    typeof retVal === "object" &&
    typeof retVal.statusCode === "number"
      ? retVal
      : null;

  const requestOrigin = ctx.event.headers?.origin || ctx.event.headers?.Origin;
  const corsHeaders = generateCorsHeaders(ctx.securityConfig, requestOrigin);
  const jwtRotationHeaders = generateJwtRotationHeaders(
    ctx.securityConfig,
    ctx.routeData
  );

  return {
    statusCode: envelope?.statusCode ?? 200,
    isBase64Encoded: envelope?.isBase64Encoded === true,
    headers: {
      "Content-Type": "application/json",
      // 1. Default security headers from config (lowest priority)
      ...ctx.securityConfig.defaultHeaders,
      // 2. CORS headers (only if origin is allowed)
      ...corsHeaders,
      // 3. JWT rotation headers (if needed)
      ...jwtRotationHeaders,
      // 4. Middleware-provided headers
      ...(ctx.responseHeaders ?? {}),
      // 5. Handler-provided headers (highest priority - can override everything)
      ...(envelope?.headers ?? {}),
    },
    body: serializeResponseBody(envelope ? envelope.body : retVal),
    // v2 HTTP APIs support a top-level `cookies` array.
    ...(envelope?.cookies ? { cookies: envelope.cookies } : {}),
  };
}

/**
 * API Gateway requires `body` to be a string; anything else comes back to
 * the caller as a malformed-response 502. Serializing in one place means
 * no handler or branch has to remember.
 */
/**
 * A request body as JSON. A body that is not JSON is the caller's error, so it
 * answers 400; it used to escape as a SyntaxError and answer 500.
 */
export function parseJsonBody(rawBody: string): unknown {
  try {
    return JSON.parse(rawBody);
  } catch {
    throw new CustomError(MALFORMED_BODY_MESSAGE, 400);
  }
}

export const MALFORMED_BODY_MESSAGE = "Request body is not valid JSON";
export const NOT_FOUND_MESSAGE = "Not found";

/**
 * The body of an error response. With `RouteConfig.errorBody`, the product's own
 * body as JSON; without it, `fallback`, which is what the library always sent.
 */
export function errorResponseBody(
  config: Pick<RouteConfig, "errorBody">,
  failure: ErrorBodyInput,
  fallback: string
): string {
  if (!config.errorBody) return fallback;
  return JSON.stringify(config.errorBody(failure));
}

/** The body of the error response for something thrown in a route's chain. */
function thrownErrorBody(config: RouteConfig, error: any, statusCode: number): string {
  const fallback = error instanceof CustomError ? error.message : error.message || JSON.stringify(error);
  const message = typeof error?.message === "string" ? error.message : String(error);
  return errorResponseBody(config, { statusCode, message, error }, fallback);
}

function serializeResponseBody(body: unknown): string {
  if (body === undefined || body === null) return "";
  return typeof body === "string" ? body : JSON.stringify(body);
}

export const lambdaRouteProxyEntryHandler =
  (config: RouteConfig, availableRouteModules: { [key: string]: any }) =>
    async (
      event: APIGatewayProxyEventV2 | APIGatewayProxyEvent | APIGatewayEvent
    ) => {
      // Load security configuration
      const securityConfig = config.security || loadSecurityConfig();
      const debug = isDebugLoggingEnabled(config);
      const logging = config.logging ?? {};

      // Always-on, credential-free: without this, disabling debug would leave no
      // record that a request happened at all.
      if (logging.requestSummary !== false) {
        console.log(requestSummary(event));
      }

      // Previously unconditional and unredacted, which wrote the caller's Bearer
      // token to CloudWatch on every request. Now debug-only AND redacted.
      if (debug) {
        console.log(
          `Event Data: ${JSON.stringify(
            safeEventForLog(event, {
              redactHeaders: logging.redactHeaders,
              redactQueryParams: logging.redactQueryParams,
            })
          )}`
        );
      }

      const isV2 = (event as APIGatewayProxyEventV2).version === "2.0";

      const isProxied = !isV2 && event.hasOwnProperty("requestContext");

      // --- v2 rawPath mode: resolve actual path instead of greedy routeKey ---
      // When useRawPath is true and the event is v2, routeKey may be
      // "ANY /prefix/{proxy+}" which is useless for resolution. Use rawPath +
      // requestContext.http.method to resolve via getRouteConfigByPath() and
      // short-circuit 404 before auth or module loading.
      if (isV2 && config.useRawPath) {
        const v2Event = event as APIGatewayProxyEventV2;
        const resolvedMethod = v2Event.requestContext.http.method;
        let resolvedRoute: ConfigRouteEntry & { params?: { [key: string]: string } };
        try {
          resolvedRoute = getRouteConfigByPath(
            v2Event.rawPath,
            resolvedMethod,
            config.routes
          );
        } catch (err: any) {
          // Early-exit 404: don't invoke auth, don't load route module, don't
          // initialise Prisma. Return immediately to save Lambda invocation cost.
          if (err instanceof CustomError && (err.httpStatusCode === 404 || err._httpStatusCode === 404)) {
            const requestOrigin = event.headers?.origin || event.headers?.Origin;
            const corsHeaders = generateCorsHeaders(securityConfig, requestOrigin);

            // CORS preflight with no declared OPTIONS route. An HTTP API answers
            // preflights from its CORS configuration only when no route matches
            // the request; a greedy `ANY` route matches OPTIONS, so preflights
            // reach the Lambda instead. A 404 fails the preflight, and the
            // browser then blocks every request that sends a non-simple header
            // such as Authorization. A preflight grants nothing: the request
            // that follows still resolves, authenticates and 404s normally.
            // API Gateway adds its configured CORS headers to this response.
            if (resolvedMethod.toUpperCase() === "OPTIONS") {
              return { statusCode: 204, headers: { ...corsHeaders }, body: "" };
            }

            return {
              statusCode: 404,
              headers: {
                "Content-Type": "application/json",
                ...corsHeaders,
              },
              body: errorResponseBody(
                config,
                { statusCode: 404, message: NOT_FOUND_MESSAGE, error: err },
                err.message
              ),
            };
          }
          throw err;
        }

        // Build a synthetic RouteEvent using the resolved route info
        const newEvent: RouteEvent = {
          routeKey: `${resolvedMethod} ${resolvedRoute.path}`,
          queryStringParameters:
            v2Event.queryStringParameters ??
            ({} as RouteEvent["queryStringParameters"]),
          pathParameters: resolvedRoute.params ?? {},
          body: v2Event.body,
          isBase64Encoded: v2Event.isBase64Encoded,
        };

        const {
          routeKey,
          queryStringParameters,
          pathParameters,
          body,
          isBase64Encoded: isBase64,
        } = newEvent;

        let retVal: any = {};
        try {
          const [method = "", path = ""] = routeKey.split(" ");
          if (
            shouldAuthorizeRoute(config, getRouteConfigEntry(config, method, path))
          ) {
            await authorizeRoute(event);
          }

          const routeModule = getRouteModule(
            config,
            method,
            path,
            availableRouteModules,
            debug
          );

          let parsedBody = undefined;
          if (body) {
            const rawBody = isBase64
              ? Buffer.from(body, "base64").toString("utf-8")
              : body;
            parsedBody = parseJsonBody(rawBody);
          }

          if (debug) {
            console.log(
              `body (isBase64Encoded=${isBase64}): ${JSON.stringify(
                redactBody(parsedBody, logging.redactBodyFields)
              )}`
            );
          }

          const routeArgs: RouteArguments = {
            query: queryStringParameters,
            params: pathParameters,
            body: parsedBody,
            rawEvent: event,
          };

          retVal = await getRouteModuleResult(routeModule, routeArgs);

          if (retVal.isBase64Encoded === true) {
            const requestOrigin = event.headers?.origin || event.headers?.Origin;
            const corsHeaders = generateCorsHeaders(securityConfig, requestOrigin);
            retVal = {
              ...retVal,
              headers: {
                ...securityConfig.defaultHeaders,
                ...corsHeaders,
                ...(routeArgs.responseHeaders ?? {}),
                ...(retVal.headers ?? {}),
              },
            };
          } else {
            retVal = finalizeApiGatewayResponse(retVal, {
              event,
              securityConfig,
              responseHeaders: routeArgs.responseHeaders,
              routeData: routeArgs.routeData,
            });
          }
        } catch (error: any) {
          console.error(
            JSON.stringify({
              name: error?.name,
              message: error?.message,
              httpStatusCode: error?.httpStatusCode ?? error?._httpStatusCode,
              stack: error?.stack,
              request: requestSummary(event),
            })
          );
          const requestOrigin = event.headers?.origin || event.headers?.Origin;
          const corsHeaders = generateCorsHeaders(securityConfig, requestOrigin);
          let headers = {
            "Content-Type": "application/json",
            ...corsHeaders,
          } as Record<string, string>;

          const statusCode =
            error instanceof CustomError
              ? error.httpStatusCode || (error as any)._httpStatusCode || 500
              : error.httpStatusCode || 500;
          retVal = {
            statusCode,
            headers,
            body: thrownErrorBody(config, error, statusCode),
          };
        }
        return retVal;
      }

      // --- Standard (non-rawPath) flow ---
      const newEvent = isV2
        ? v2ApiGatewayEvent(event as APIGatewayProxyEventV2)
        : v1ApiGatewayEvent(event as APIGatewayProxyEvent, config);

      const {
        routeKey,
        queryStringParameters,
        pathParameters,
        body,
        isBase64Encoded,
      } = newEvent;

      let retVal: any = {};
      try {
        const [method = "", path = ""] = routeKey.split(" ");
        if (
          shouldAuthorizeRoute(config, getRouteConfigEntry(config, method, path))
        ) {
          await authorizeRoute(event);
        }

        const routeModule = getRouteModule(
          config,
          method,
          path,
          availableRouteModules,
          debug
        );

        // Parse first, log once.
        //
        // This previously logged the body up to THREE times per request — `body:`,
        // then `parsing body directly:`/`decodedBody:`, then `parsedBody:` — all
        // unconditional and unredacted. That is a request-payload leak (bodies
        // carry credentials on auth routes and personal data on ingest routes)
        // and it tripled log volume for no diagnostic gain, since the three lines
        // held the same content.
        let parsedBody = undefined;
        if (body) {
          const rawBody = isBase64Encoded
            ? Buffer.from(body, "base64").toString("utf-8")
            : body;
          parsedBody = parseJsonBody(rawBody);
        }

        if (debug) {
          console.log(
            `body (isBase64Encoded=${isBase64Encoded}): ${JSON.stringify(
              redactBody(parsedBody, logging.redactBodyFields)
            )}`
          );
        }

        const routeArgs: RouteArguments = {
          query: queryStringParameters,
          params: pathParameters,
          body: parsedBody,
          rawEvent: event,
        };

        retVal = await getRouteModuleResult(routeModule, routeArgs);

        // Binary pass-through: if the handler explicitly sets isBase64Encoded: true,
        // the response is a pre-formed API Gateway response (binary proxy, file download, etc.).
        // Pass it through without JSON-wrapping or header overriding.
        if (retVal.isBase64Encoded === true) {
          // Merge CORS + security headers beneath handler-provided headers so binary
          // endpoints still get proper CORS without having to set them manually.
          const requestOrigin = event.headers?.origin || event.headers?.Origin;
          const corsHeaders = generateCorsHeaders(securityConfig, requestOrigin);
          retVal = {
            ...retVal,
            headers: {
              ...securityConfig.defaultHeaders,
              ...corsHeaders,
              ...(routeArgs.responseHeaders ?? {}),
              ...(retVal.headers ?? {}),
            },
          };
        } else {
          // Handler misconfiguration guard, unchanged and still v1-only:
          // a REST-proxy handler that sets a status but no body is almost
          // always a mistake, and this has thrown since before the
          // unified normalizer existed.
          if (isProxied && retVal?.statusCode && !retVal?.body) {
            // Log the shape, not the contents. This is a handler misconfiguration,
            // so the useful signal is which route returned what status with which
            // keys — dumping the whole response object risks emitting response
            // payload (tokens on auth routes, personal data elsewhere) into logs.
            console.error(
              JSON.stringify({
                message: "body must be included when status code is set",
                request: requestSummary(event),
                statusCode: retVal.statusCode,
                responseKeys: Object.keys(retVal ?? {}),
              })
            );
            throw new CustomError("No body found", 500);
          }

          retVal = finalizeApiGatewayResponse(retVal, {
            event,
            securityConfig,
            responseHeaders: routeArgs.responseHeaders,
            routeData: routeArgs.routeData,
          });
        }
      } catch (error: any) {
        // `Error.message` and `Error.stack` are NON-ENUMERABLE, so the previous
        // `JSON.stringify({ error, stack: error.stack })` serialized `error` as
        // `{}` and threw the message away — every failure logged as
        // `{"error":{},"stack":"..."}`. Pull the fields out explicitly.
        console.error(
          JSON.stringify({
            name: error?.name,
            message: error?.message,
            httpStatusCode: error?.httpStatusCode ?? error?._httpStatusCode,
            stack: error?.stack,
            request: requestSummary(event),
          })
        );
        const requestOrigin = event.headers?.origin || event.headers?.Origin;
        const corsHeaders = (isProxied || isV2)
          ? generateCorsHeaders(securityConfig, requestOrigin)
          : {};
        let headers = {
          "Content-Type": "application/json",
          ...corsHeaders,
        } as Record<string, string>;

        let statusCode = 500;

        if (isProxied) {
          const isOptions =
            (event.requestContext as any).httpMethod === "OPTIONS";
          if (isOptions) {
            statusCode = 200;
          } else {
            statusCode = error.httpStatusCode || 500;
          }
          headers = {
            ...headers,
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods":
              "GET, POST, PUT, DELETE, PATCH, OPTIONS",
            "Access-Control-Allow-Headers":
              "Content-Type, Authorization, X-Amz-Date, X-Api-Key, X-Amz-Security-Token",
            "Access-Control-Allow-Credentials": "true",
          };
        } else if (isV2) {
          statusCode = error.httpStatusCode || 500;
        }
        if (error instanceof CustomError) {
          statusCode = error.httpStatusCode || (error as any)._httpStatusCode || 500;
        }
        retVal = {
          statusCode,
          headers,
          body: thrownErrorBody(config, error, statusCode),
        };
      }
      return retVal;
    };
