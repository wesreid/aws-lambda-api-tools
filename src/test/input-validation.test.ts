import * as Joi from "joi";
import {
  inputFindings,
  lambdaRouteProxyEntryHandler,
  schemaValidationMiddleware,
  withInputValidation,
} from "../index";

const routeSchema = {
  params: { id: Joi.string().required() },
  query: { limit: Joi.number().default(20) },
  requestBody: Joi.object({ name: Joi.string().required(), active: Joi.boolean() }),
};
const config = (inputValidation?: any) => ({
  routes: [{ path: "/things/{id}", method: "POST", handlerPath: "src/routes/things", description: "", generateOpenApiDocs: false }],
  useRawPath: true,
  inputValidation,
}) as any;
const event = (body: unknown, query = {}) => ({
  version: "2.0",
  rawPath: "/things/t-1",
  headers: {},
  queryStringParameters: query,
  requestContext: { http: { method: "POST" } },
  body: JSON.stringify(body),
}) as any;

let order: string[];
const auth = (args: any) => (order.push("auth"), args);
const handler = jest.fn(async (args: any) => (order.push("handler"), { body: args.body, query: args.query }));
const call = async (chain: any[], inputValidation: any, body: unknown, query = {}) =>
  (await lambdaRouteProxyEntryHandler(config(inputValidation), {
    "src/routes/things": { routeChain: chain, routeSchema },
  })(event(body, query))) as any;

beforeEach(() => {
  order = [];
  handler.mockClear();
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe("RouteConfig.inputValidation", () => {
  test("without it, a chain runs exactly as written", async () => {
    expect((await call([auth, handler], undefined, {})).statusCode).toBe(200);
  });

  test("a chain with no validation refuses a bad request, after sign-in and before the handler", async () => {
    const res = await call([auth, handler], {}, { active: true });
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain('"name" is required');
    expect(order).toEqual(["auth"]);
  });

  test("a good request reaches the handler with the schema's values", async () => {
    const res = await call([auth, handler], {}, { name: "a", active: "true" }, { limit: "5" });
    expect(JSON.parse(res.body)).toEqual({ body: { name: "a", active: true }, query: { limit: 5 } });
  });

  test("a chain that validates already is not validated twice", () => {
    const module = { routeChain: [schemaValidationMiddleware(routeSchema), auth, handler], routeSchema };
    expect(withInputValidation(module, "src/routes/things", {})).toBe(module);
  });

  test.each([
    ["with no validation", () => [auth, handler]],
    ["that validates already", () => [schemaValidationMiddleware(routeSchema), auth, handler]],
  ])("a log-only route %s refuses and changes nothing, and reports", async (_name, chain) => {
    const report = jest.fn();
    const res = await call(chain(), { logOnly: new Set(["src/routes/things"]), report }, { active: "true" }, { limit: "5" });
    expect(JSON.parse(res.body)).toEqual({ body: { active: "true" }, query: { limit: "5" } });
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0][0]).toEqual({
      handlerPath: "src/routes/things",
      findings: [
        { part: "body", field: "name", effect: "refused", code: "any.required" },
        { part: "query", field: "limit", effect: "changed", code: "converted" },
      ],
    });
  });

  test("a report that throws does not break the request", async () => {
    const report = () => { throw new Error("no"); };
    const res = await call([auth, handler], { logOnly: new Set(["src/routes/things"]), report }, {});
    expect(res.statusCode).toBe(200);
  });
});

describe("inputFindings", () => {
  test("says when a part would be dropped because the schema does not describe it", () => {
    expect(inputFindings({}, { query: { page: "2" } })).toEqual([
      { part: "query", field: "page", effect: "dropped", code: "undeclared" },
    ]);
  });

  test("never gives a value, nor a name that could be one", () => {
    const schema = { requestBody: Joi.object({ email: Joi.string().valid("x") }), query: {} };
    const said = JSON.stringify(
      inputFindings(schema, { body: { email: "pat@example.com" }, query: { "pat@example.com": "1", "5185550183": "1" } })
    );
    expect(said).not.toMatch(/pat|5185550183/);
    expect(said).toContain("(unnamed)");
  });

  test("a request the schema leaves as it is reports nothing", () => {
    expect(inputFindings(routeSchema, { params: { id: "a" }, query: { limit: 3 }, body: { name: "a", extra: [1, { b: 2 }] } })).toEqual([]);
  });
});
