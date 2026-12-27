export type {
  AsyncBindingConfig,
  AsyncBindingLifecycleEvent,
  BaseResponseObject,
  BaseRouteResponse,
  MiddlewareArgumentsInputFunction,
  MiddlewareChain,
  MiddlewareSchemaInputFunction,
  ResponseData,
  ResponseError,
  ResponseObject,
  RouteArguments,
  RouteModule,
  RouteResponse,
  RouteSchema,
  RouteResponseSchema,
  ErrorBodyInput,
  InputValidationConfig,
  InputValidationFinding,
  SchemaValidationMiddleware,
  ValidatedRouteChain,
  ConfigRouteEntry,
  RouteConfig,
  OpenApiConfig,
  SecuritySchemeObject,
  Permission,
  SecurityConfig,
  LoggingConfig,
} from "./lib/types-and-interfaces";

export { CustomError } from "./lib/custom-error";

// Exported so consumers can apply the same masking to their own logging rather
// than reimplementing (and inevitably missing multiValueHeaders or rawQueryString).
export {
  REDACTED,
  DEFAULT_REDACTED_HEADERS,
  DEFAULT_REDACTED_QUERY_PARAMS,
  DEFAULT_REDACTED_BODY_FIELDS,
  redactHeaders,
  redactQueryParams,
  redactBody,
  safeEventForLog,
  requestSummary,
} from "./lib/log-redaction";

export { lambdaRouteProxyEntryHandler, getRouteConfigByPath } from "./lib/lambda-route-proxy-entry-handler";

// Greedy-proxy route registration: derive the API Gateway routes for a route
// table (useRawPath mode), and check that every route still resolves to itself.
export {
  urlGroupOf,
  greedyPathsFor,
  deriveUrlGroups,
  findMisroutedRoutes,
} from "./lib/greedy-routes";

export { lambdaRouteProxyPathNotFound } from "./lib/lambda-route-proxy-path-not-found";

export { schemaValidationMiddleware, validatedSchemaOf } from "./lib/middlewares/route-module-schema-validation-middleware";

export { withInputValidation, inputFindings } from "./lib/input-validation";

export { jwtValidationMiddleware } from "./lib/middlewares/route-module-jwt-validation-middleware";

export {
  addResponseHeader,
  addResponseHeaders,
  addConditionalHeader,
  addRateLimitHeaders,
  addCacheHeaders,
  addSecurityHeaders,
  addAuthHeaders,
} from "./lib/middleware-helpers";

export { createDevServer } from "./lib/dev-server";
export type { DevServerOptions } from "./lib/dev-server";

export {
  generateRouteSwaggerSpec,
  deriveTagFromPath,
} from "./lib/swagger-route-specification-generator";
export type { SwaggerGeneratorOptions } from "./lib/swagger-route-specification-generator";

// Standard OpenAPI `security`, declared by the product on its own middleware.
export {
  declareSecurity,
  securityDeclarationOf,
  securityOfChain,
} from "./lib/openapi-security";
export type { SecurityDeclaration, SecurityRequirementObject } from "./lib/openapi-security";

export { buildOpenApiDocument } from "./lib/openapi-document-generator";
export { toOpenApi31Schema, toOpenApi31Operation } from "./lib/openapi-31";
export type { RouteOpenApiDocument, BuildOpenApiDocumentOptions } from "./lib/openapi-document-generator";

export {
  generateRouteModules,
  checkRouteModules,
  collectHandlerPaths,
  renderRouteModules,
  handlerPathToIdentifier,
  extractNamespaceFromFilename,
} from "./lib/route-modules-generator";
export type {
  RouteModulesGeneratorOptions,
  GenerateRouteModulesResult,
  CheckRouteModulesResult,
} from "./lib/route-modules-generator";

/**
 * Runtime utility: filter a RouteConfig to only include routes belonging to a
 * specific namespace. Used by multi-Lambda deployments where each Lambda
 * handles only its namespace's routes.
 */
export function filterRoutesByNamespace(
  config: import("./lib/types-and-interfaces").RouteConfig,
  namespace: string,
): import("./lib/types-and-interfaces").RouteConfig {
  return {
    ...config,
    routes: config.routes.filter((r) => r.namespace === namespace),
  };
}
