import joi, { Schema } from "joi";
import {
  InputValidationConfig,
  InputValidationFinding,
  MiddlewareArgumentsInputFunction,
  RouteArguments,
  RouteSchema,
} from "./types-and-interfaces";
import { schemaValidationMiddleware, validatedSchemaOf } from "./middlewares/route-module-schema-validation-middleware";

/** A field name a schema or a caller could plausibly have declared, never a value used as a key. */
const FIELD_NAME = /^[A-Za-z_][\w.\-]{0,63}$/;
const fieldOf = (path: ReadonlyArray<string | number>): string =>
  path.map((p) => (typeof p === "number" ? "[]" : FIELD_NAME.test(p) ? p : "(unnamed)")).join(".") || "(whole)";

/** Fields whose value Joi changes: `"10"` to `10`, or an absent field to its default. */
function changedFields(
  before: unknown,
  after: unknown,
  path: Array<string | number> = []
): Array<{ field: string; code: string }> {
  if (before === after) return [];
  if (Array.isArray(before) && Array.isArray(after)) {
    return after.flatMap((v, i) => changedFields(before[i], v, [...path, i]));
  }
  const isRecord = (v: unknown) => Object.prototype.toString.call(v) === "[object Object]";
  if (isRecord(before) && isRecord(after)) {
    const from = before as Record<string, unknown>;
    const to = after as Record<string, unknown>;
    return [...new Set([...Object.keys(from), ...Object.keys(to)])].flatMap((k) =>
      changedFields(from[k], to[k], [...path, k])
    );
  }
  const code = before === undefined ? "default" : after === undefined ? "removed" : "converted";
  return [{ field: fieldOf(path), code }];
}

const PARTS = [
  { part: "params", key: "params", options: {} },
  { part: "body", key: "requestBody", options: { allowUnknown: true } },
  { part: "query", key: "query", options: {} },
] as const;

/**
 * What enforcing `routeSchema` would do to this request: what it would refuse, what it
 * would change, and what it would drop because the schema does not describe it. Names of
 * fields and Joi's own rule codes only: never a value, and never Joi's message, which
 * can quote one.
 */
export function inputFindings(routeSchema: RouteSchema, args: RouteArguments): InputValidationFinding[] {
  const findings: InputValidationFinding[] = [];
  for (const { part, key, options } of PARTS) {
    const sent = args[part];
    const schema = routeSchema[key] as Schema | Record<string, Schema> | undefined;
    if (!schema) {
      const names = sent && typeof sent === "object" ? Object.keys(sent) : [];
      for (const name of names) findings.push({ part, field: fieldOf([name]), effect: "dropped", code: "undeclared" });
      continue;
    }
    const { error, value } = joi.compile(schema).validate(sent || {}, { ...options, abortEarly: false });
    if (error) {
      for (const d of error.details) findings.push({ part, field: fieldOf(d.path), effect: "refused", code: d.type });
    } else {
      for (const c of changedFields(sent || {}, value)) findings.push({ part, ...c, effect: "changed" });
    }
  }
  const seen = new Set<string>();
  return findings.filter((f) => {
    const id = `${f.part} ${f.field} ${f.effect} ${f.code}`;
    return !seen.has(id) && !!seen.add(id);
  });
}

/**
 * A route's chain with its schema run by default.
 *
 * - A chain that already has `schemaValidationMiddleware` is left as it is.
 * - Any other gets it just before the handler, after sign-in and permission checks.
 * - For a `logOnly` route nothing is refused or changed: the request goes to the handler
 *   as it came, and `report` is told what enforcing the schema would have done.
 *
 * For a product that wraps its chains itself: call it on the module before wrapping it.
 * Otherwise set `RouteConfig.inputValidation` and the entry handler does this.
 */
export function withInputValidation<
  M extends { routeChain: ReadonlyArray<MiddlewareArgumentsInputFunction>; routeSchema?: RouteSchema }
>(
  routeModule: M,
  handlerPath: string,
  config: InputValidationConfig
): M {
  const { routeChain, routeSchema = {} } = routeModule;
  const logOnly = config.logOnly?.has(handlerPath) ?? false;
  const step = (schema: RouteSchema): MiddlewareArgumentsInputFunction =>
    logOnly ? reportStep(schema, handlerPath, config) : schemaValidationMiddleware(schema);

  const alreadyValidates = routeChain.some((fn) => validatedSchemaOf(fn));
  if (alreadyValidates && !logOnly) return routeModule;
  const chain = alreadyValidates
    ? routeChain.map((fn) => {
        const schema = validatedSchemaOf(fn);
        return schema ? step(schema) : fn;
      })
    : [...routeChain.slice(0, -1), step(routeSchema), ...routeChain.slice(-1)];
  return { ...routeModule, routeChain: chain };
}

function reportStep(
  routeSchema: RouteSchema,
  handlerPath: string,
  config: InputValidationConfig
): MiddlewareArgumentsInputFunction {
  return (args) => {
    try {
      const findings = inputFindings(routeSchema, args);
      if (findings.length > 0) (config.report ?? logFindings)({ handlerPath, findings });
    } catch {
      // Reporting never breaks a request.
    }
    return args;
  };
}

function logFindings(report: { handlerPath: string; findings: InputValidationFinding[] }): void {
  console.log(JSON.stringify({ message: "input validation (log only)", ...report }));
}
