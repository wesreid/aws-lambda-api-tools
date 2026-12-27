import joi from 'joi';
import { RouteArguments, RouteSchema, SchemaValidationMiddleware } from '../types-and-interfaces';
import { CustomError } from '../custom-error';

/**
 * Marks a function as the step that runs a route's Joi schema, and holds that schema.
 * `Symbol.for`, so a second copy of this package in a bundle still recognises it.
 */
const VALIDATES = Symbol.for("aws-lambda-api-tools.schemaValidation");

function markSchemaValidation(
  fn: (args: RouteArguments) => RouteArguments,
  routeSchema: RouteSchema
): SchemaValidationMiddleware {
  Object.defineProperty(fn, VALIDATES, { value: routeSchema });
  return fn as SchemaValidationMiddleware;
}

/** The schema a step validates, or undefined when the step is not a schema validation. */
export function validatedSchemaOf(step: unknown): RouteSchema | undefined {
  return typeof step === "function" ? (step as any)[VALIDATES] : undefined;
}

/**
 * Validate a request's params, query and body against the route's schema, and
 * answer 400 listing every failure.
 *
 * It writes nothing to the log. It used to log the whole incoming argument object
 * (which carries the raw event, so the caller's Authorization header), each schema,
 * and the body twice, on every request. A rejection's reasons are in the 400 itself.
 */
export const schemaValidationMiddleware = (routeSchema: RouteSchema): SchemaValidationMiddleware => markSchemaValidation((incomingData) => {
  let { params, body, query, ...rest } = incomingData;
  params = params || {};
  body = body || {};
  query = query || {};
  const { params: sParams, requestBody: sBody, query: sQuery } = routeSchema;
  const validatedOutput: RouteArguments = {};
  const errorMap = {
    params: [] as Array<any>,
    body: [] as Array<any>,
    query: [] as Array<any>,
  };
  if (sParams) {
    try {
      validatedOutput.params = joi.attempt(params, joi.compile(sParams), { abortEarly: false });
    } catch (err: any) {
      errorMap.params.push(...err.details.map((d: { message: any; }) => d.message));
    }
  }
  if (sBody) {
    try {
      validatedOutput.body = joi.attempt(body, joi.compile(sBody), { allowUnknown: true, abortEarly: false });
    } catch (err: any) {
      errorMap.body.push(...err.details.map((d: { message: any; }) => d.message));
    }
  }
  if (sQuery) {
    try {
      validatedOutput.query = joi.attempt(query, joi.compile(sQuery), { abortEarly: false });
    } catch (err: any) {
      errorMap.query.push(...err.details.map((d: { message: any; }) => d.message));
    }
  }
  if (errorMap.body.length || errorMap.params.length || errorMap.query.length) {
    const validationErrorMessage = `The request contains validation errors.
    ${errorMap.params.length ? 'Path Parameters:\n' + errorMap.params.join('\n') : ''}
    ${errorMap.query.length ? 'Querystring Parameters:\n' + errorMap.query.join('\n') : ''}
    ${errorMap.body.length ? 'Request Body:\n' + errorMap.body.join('\n') : ''}
    `;
    throw new CustomError(validationErrorMessage, 400);
  } else {
    return {
      ...validatedOutput,
      ...rest,
    };
  }
}, routeSchema);

export default schemaValidationMiddleware;
