import * as path from "path";
import * as ts from "typescript";

const PRELUDE = `
  import { RouteModule, RouteArguments, MiddlewareArgumentsInputFunction, ValidatedRouteChain, schemaValidationMiddleware } from "../index";
  const routeSchema = {};
  const auth = async (a: RouteArguments) => a;
  const loose = (a: any): any => a;
  const permission = (_: string): MiddlewareArgumentsInputFunction => loose;
  const handler = async (a: RouteArguments) => ({ ok: !!a });
  const list: MiddlewareArgumentsInputFunction[] = [auth];
  const shared = [auth, permission("x")] as const;
  const helper = (h: MiddlewareArgumentsInputFunction): MiddlewareArgumentsInputFunction[] => [auth, h];
  const typedHelper = (h: MiddlewareArgumentsInputFunction): ValidatedRouteChain => [auth, schemaValidationMiddleware(routeSchema), h];
`;

/** Which of these route modules the compiler accepts, from one compiler run. */
function accepted(modules: string[]): Set<string> {
  const files = new Map(modules.map((m, i) => [path.join(__dirname, `__route-${i}.ts`), m]));
  const options: ts.CompilerOptions = {
    strict: true, noEmit: true, skipLibCheck: true, esModuleInterop: true, types: ["node"],
    module: ts.ModuleKind.CommonJS, moduleResolution: ts.ModuleResolutionKind.NodeJs, target: ts.ScriptTarget.ES2020,
  };
  const host = ts.createCompilerHost(options);
  const { getSourceFile, fileExists } = host;
  host.fileExists = (f) => files.has(f) || fileExists(f);
  host.getSourceFile = (f, v, ...rest) =>
    files.has(f) ? ts.createSourceFile(f, `${PRELUDE}export default ${files.get(f)};`, v) : getSourceFile(f, v, ...rest);
  const program = ts.createProgram([...files.keys()], options, host);
  return new Set(
    [...files].filter(([f]) => program.getSemanticDiagnostics(program.getSourceFile(f)).length === 0).map(([, m]) => m)
  );
}
const V = "schemaValidationMiddleware(routeSchema)";
const route = (chain: string, end = "satisfies RouteModule") => `{ routeChain: ${chain}, routeSchema } ${end}`;

const COMPILES = [
  `[auth, permission("x"), ${V}, handler]`,
  `[${V}, auth, auth, auth, permission("x"), handler]`,
  `[...list, ${V}, handler]`,
  `[...shared, ${V}, handler]`,
  `typedHelper(handler)`,
].map((c) => route(c));
const DOES_NOT = [
  ...[
    `[handler]`,
    `[auth, permission("x"), handler]`,
    `[auth, loose, handler]`,
    `[...list, handler]`,
    `[...shared, handler]`,
    `helper(handler)`,
    `[auth, handler, ${V}]`,
    `[${V}]`,
  ].map((c) => route(c)),
  route(`[auth, permission("x"), handler]`, "as RouteModule"),
];

describe("a route module compiles only when its chain runs its schema", () => {
  let ok: Set<string>;
  beforeAll(() => {
    ok = accepted([...COMPILES, ...DOES_NOT]);
  }, 60_000);

  test.each(COMPILES)("compiles: %s", (m) => expect(ok.has(m)).toBe(true));
  test.each(DOES_NOT)("does not compile: %s", (m) => expect(ok.has(m)).toBe(false));
});
