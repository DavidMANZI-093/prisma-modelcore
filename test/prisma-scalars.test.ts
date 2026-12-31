import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { generateModel, type PrismaField } from "../src/parser";
import { SCALAR_SPECS, generateScalarsModule } from "../src/scalars";
import * as scalarRuntime from "../src/scalars";

/* Prisma scalars with no built-in ModelCore type: BigInt, Decimal, Bytes. */

function field(name: string, type: string, extra: Partial<PrismaField> = {}): PrismaField {
  return { name, type, isArray: false, required: true, isRelation: false, relationField: null, attributes: {}, ...extra };
}

function schemaLine(code: string, name: string): string {
  const line = code.split("\n").find((l) => l.trim().startsWith(`${name}:`));
  assert.ok(line, `no schema entry for ${name}`);
  return line.trim();
}

const modelOf = (...fields: PrismaField[]) => generateModel({ name: "M", fields }, []);

test("BigInt maps to the generated PrismaBigInt type", () => {
  const code = modelOf(field("quota", "BigInt", { required: false }));
  assert.equal(schemaLine(code, "quota"), "quota: { type: PrismaBigInt, coerce: true, afterChecks: unwrapPrismaScalar, optional: true },");
  assert.match(code, /import \{ Base, type SchemaDefinition \} from '@bufferpunk\/modelcore';/);
  assert.match(code, /import \{ PrismaBigInt, unwrapPrismaScalar \} from '\.\/PrismaScalars';/);
});

test("Decimal and Bytes map to generated custom types", () => {
  const code = modelOf(field("price", "Decimal"), field("blob", "Bytes"));
  assert.equal(schemaLine(code, "price"), "price: { type: PrismaDecimal, coerce: true, afterChecks: unwrapPrismaScalar },");
  assert.equal(schemaLine(code, "blob"), "blob: { type: PrismaBytes, coerce: true, afterChecks: unwrapPrismaScalar },");
  assert.match(code, /import \{ PrismaBytes, PrismaDecimal, unwrapPrismaScalar \} from '\.\/PrismaScalars';/);
  assert.doesNotMatch(generateScalarsModule(), /PrismaJson/);
  assert.deepEqual(Object.keys(SCALAR_SPECS).sort(), ["BigInt", "Bytes", "Decimal"]);
});

test("scalar lists validate each element with the scalar's config", () => {
  const code = modelOf(field("ids", "BigInt", { isArray: true }));
  assert.equal(schemaLine(code, "ids"), "ids: { type: Array, values: { type: PrismaBigInt, coerce: true, afterChecks: unwrapPrismaScalar } },");
});

test("Json lists use the configured item schema", () => {
  const code = generateModel(
    { name: "M", fields: [field("docs", "Json", { isArray: true })] },
    [],
    { docs: "type: String" },
  );
  assert.equal(schemaLine(code, "docs"), "docs: { type: Array, values: { type: String } },");
  assert.doesNotMatch(code, /PrismaJson/);
});

test("Int, Float, String and DateTime mappings are unchanged", () => {
  const code = modelOf(field("n", "Int"), field("f", "Float"), field("s", "String"), field("d", "DateTime"));
  assert.equal(schemaLine(code, "n"), "n: { type: Number },");
  assert.equal(schemaLine(code, "f"), "f: { type: Number },");
  assert.equal(schemaLine(code, "s"), "s: { type: String },");
  assert.equal(schemaLine(code, "d"), "d: { type: Date, coerce: true },");
});

test("defaults are typed to the field (Prisma's DMMF passes BigInt/Decimal/Json defaults as strings)", () => {
  const withDefault = (type: string, def: string) =>
    schemaLine(
      generateModel(
        { name: "M", fields: [field("x", type, { attributes: { default: def } })] },
        [],
        type === "Json" ? { x: "type: Object, keys: {}" } : {},
      ),
      "x",
    );

  assert.match(withDefault("BigInt", '"1"'), /default: BigInt\("1"\)/);
  assert.match(withDefault("BigInt", "0"), /default: BigInt\("0"\)/);
  assert.match(withDefault("Int", '"5"'), /default: 5 /);
  assert.match(withDefault("Decimal", '"0.00"'), /default: "0.00"/);
  assert.match(withDefault("Json", '"{}"'), /default: \(\) => \(\{\}\)/);
  assert.match(withDefault("Json", '"[]"'), /default: \(\) => \(\[\]\)/);
  assert.match(withDefault("Json", JSON.stringify('{"a":"b"}')), /default: \(\) => \(\{"a":"b"\}\)/);
  assert.match(withDefault("Json", JSON.stringify('"text"')), /default: "text"/);
  assert.match(withDefault("String", JSON.stringify('say "hi"')), /default: "say \\"hi\\""/);
  assert.match(withDefault("Boolean", "true"), /default: true/);
  assert.doesNotMatch(withDefault("String", 'dbgenerated("gen_random_uuid()")'), /default/);
  assert.doesNotMatch(withDefault("Json", '"not json"'), /default/);
});

/* Runtime: the generated module against the real @bufferpunk/modelcore. */

// tsx may load modelcore once as CJS and once as ESM, so errors are matched by name and code.
const INVALID_TYPE = { name: "TypeValidationError", code: "INVALID_TYPE" };
const MODELCORE_URL = pathToFileURL(require.resolve("@bufferpunk/modelcore")).href;

async function modelWith(conf: (s: any, mc: any) => Record<string, unknown>) {
  const s = scalarRuntime;
  const mc = await import(MODELCORE_URL);
  class Row extends mc.Base {
    static override schema = conf(s, mc);
  }
  const check = (key: string, value: unknown) => (Row.prototype as any).runValidate((Row as any).schema[key], value, key, false);
  return { Row, check, mc };
}

test("PrismaDecimal accepts numbers, numeric strings and Decimal objects; rejects the rest", async () => {
  const { check, mc } = await modelWith((s) => ({ d: { type: s.PrismaDecimal, coerce: true, afterChecks: s.unwrapPrismaScalar } }));
  const decimalLike = { toFixed: () => "1000.10", isFinite: () => true };
  assert.equal(check("d", 1000.1), 1000.1);
  assert.equal(check("d", "1000.10"), "1000.10");
  assert.equal(check("d", decimalLike), decimalLike);
  for (const value of ["", " 7", "12abc", NaN, Infinity, { toFixed: () => "NaN", isFinite: () => false }, true]) {
    assert.throws(() => check("d", value), INVALID_TYPE);
  }
});

test("PrismaBigInt accepts bigint and safe integers; rejects floats, NaN and strings", async () => {
  const { check } = await modelWith((s) => ({ q: { type: s.PrismaBigInt, coerce: true, afterChecks: s.unwrapPrismaScalar } }));
  assert.equal(check("q", 10n), 10n);
  assert.equal(check("q", 10), 10);
  for (const value of [1.5, NaN, 2 ** 53, "10"]) {
    assert.throws(() => check("q", value), INVALID_TYPE);
  }
});

test("PrismaBytes accepts Uint8Array and Buffer, rejects strings", async () => {
  const { check, mc } = await modelWith((s) => ({ b: { type: s.PrismaBytes, coerce: true, afterChecks: s.unwrapPrismaScalar } }));
  const bytes = new Uint8Array([1, 2]);
  assert.equal(check("b", bytes), bytes);
  assert.ok(check("b", Buffer.from("x")) instanceof Uint8Array);
  assert.throws(() => check("b", "AQI="), INVALID_TYPE);
});

test("a typed Json default gives each instance its own object", async () => {
  const { Row } = await modelWith(() => ({ limits: { type: Object, keys: {}, default: () => ({}) } }));
  const a: any = new Row({});
  const b: any = new Row({});
  assert.deepEqual(a.limits, {});
  assert.notEqual(a.limits, b.limits);
});

test("generated models using every scalar type-check under strict TypeScript", async () => {
  const ts = await import("typescript");
  const dir = fs.mkdtempSync(path.join(__dirname, ".tmp-typecheck-"));
  try {
    const model = generateModel(
      {
        name: "Ledger",
        fields: [
          field("id", "String", { attributes: { id: null } }),
          field("quota", "BigInt", { required: false }),
          field("count", "BigInt", { attributes: { default: '"0"' } }),
          field("price", "Decimal", { attributes: { default: '"0.00"' } }),
          field("meta", "Json", { attributes: { default: '"{}"' } }),
          field("blob", "Bytes", { required: false }),
          field("docs", "Json", { isArray: true }),
        ],
      },
      [],
      {
        meta: 'type: Object, keys: { "theme": { type: String, enum: ["light", "dark"], optional: true } }',
        docs: "type: String",
      },
    );
    fs.writeFileSync(path.join(dir, "Ledger.ts"), model);
    // Point the shim at the source module; consumers resolve 'prisma-modelcore/scalars' via package exports.
    fs.writeFileSync(
      path.join(dir, "PrismaScalars.ts"),
      generateScalarsModule().replace("'prisma-modelcore/scalars'", "'../../src/scalars'"),
    );
    const program = ts.createProgram([path.join(dir, "Ledger.ts")], {
      strict: true,
      noImplicitOverride: true,
      noUncheckedIndexedAccess: true,
      noEmit: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      allowImportingTsExtensions: true,
      skipLibCheck: true,
    });
    const errors = ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
    assert.deepEqual(errors, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
