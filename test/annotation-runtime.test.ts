import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { compileAnnotations } from "../src/annotation";
import { generateModel, type PrismaField } from "../src/parser";

/*
 * Runtime conformance for @mc annotations: the generated model is loaded
 * against the real @bufferpunk/modelcore and exercised with values.
 * These tests pin runtime semantics (inclusive bounds, UTF-16 string
 * lengths, null-as-missing, dropped undeclared keys;
 * see docs/annotation-language.md, section 8).
 */

const SCHEMA = `model Row {
  /// @mc
  /// keys: {}
  empty Json?

  /// @mc
  /// keys:
  ///   theme: string("light", "dark")
  ///   retries: number(0..10)
  ///   nick?: string(1..80)
  ///   tags?: string(1..3)[]
  meta Json?

  /// @mc
  /// values: number(0..)
  nums Json?

  /// @mc
  /// string(2..2)
  emoji Json?

  /// @mc
  /// number(..10)
  score Json?

  /// @mc
  /// keys:
  ///   billing: Address
  ///   previous: Address[]
  profile Json?

  /// @mc
  /// @mc.define Address
  /// keys:
  ///   city: string
  ///   country?: string
  shipping Json?

  /// @mc
  /// string[]
  tagsList Json[]?

  /// @mc
  /// @mc.define point
  /// keys:
  ///   x: number
  ///   y: number
  /// keys:
  ///   home: point
  localRef Json?
}
`;

const JSON_FIELDS = [
  "empty",
  "meta",
  "nums",
  "emoji",
  "score",
  "profile",
  "shipping",
  "tagsList",
  "localRef",
];

function field(name: string, extra: Partial<PrismaField> = {}): PrismaField {
  return {
    name,
    type: "Json",
    isArray: name === "tagsList",
    required: false,
    isRelation: false,
    relationField: null,
    attributes: {},
    ...extra,
  };
}

async function loadRow(): Promise<any> {
  const fragments = compileAnnotations(
    SCHEMA,
    JSON_FIELDS.map((f) => ({ model: "Row", field: f })),
  ).get("Row")!;

  const dir = fs.mkdtempSync(path.join(__dirname, ".tmp-annotation-runtime-"));
  const file = path.join(dir, "Row.ts");
  try {
    fs.writeFileSync(
      file,
      generateModel(
        { name: "Row", fields: JSON_FIELDS.map((f) => field(f)) },
        [],
        Object.fromEntries(fragments),
      ),
    );
    const mod = await import(pathToFileURL(file).href);
    return {
      Row: mod.Row,
      cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
    };
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

test("empty objects drop every key and nullability follows ModelCore missing semantics", async () => {
  const { Row, cleanup } = await loadRow();
  try {
    const row = new Row({ empty: { anything: 1, other: "x" } });
    assert.deepEqual({ ...row.empty }, {});
    assert.equal(row.empty.anything, undefined);

    const valid = { theme: "dark", retries: 3 };
    // Optional column: missing is undefined; explicit null does not fail
    // validation and is stored as null.
    assert.equal(new Row({}).meta, undefined);
    assert.equal(new Row({ meta: null }).meta, null);
    // Required entry: missing or null — both fail.
    assert.throws(() => new Row({ meta: {} }), /Missing required property/);
    assert.throws(
      () => new Row({ meta: { theme: null, retries: 3 } }),
      /Missing required property/,
    );
    assert.equal(new Row({ meta: valid }).meta.theme, "dark");
    // Optional entry: missing is undefined; explicit null is stored null.
    assert.equal(new Row({ meta: valid }).meta.nick, undefined);
    assert.equal(new Row({ meta: { ...valid, nick: null } }).meta.nick, null);
    // Undeclared keys are dropped, not kept.
    const withExtra = new Row({ meta: { ...valid, surprise: true } });
    assert.equal(withExtra.meta.surprise, undefined);
    assert.ok(!Object.keys({ ...withExtra.meta }).includes("surprise"));
  } finally {
    cleanup();
  }
});

test("numeric ranges are inclusive, open-ended, and accept fractions", async () => {
  const { Row, cleanup } = await loadRow();
  try {
    const mk = (retries: number) => ({ theme: "light", retries });
    assert.equal(new Row({ meta: mk(0) }).meta.retries, 0);
    assert.equal(new Row({ meta: mk(10) }).meta.retries, 10);
    assert.equal(new Row({ meta: mk(3.5) }).meta.retries, 3.5);
    assert.throws(() => new Row({ meta: mk(-0.1) }), /Value too small/);
    assert.throws(() => new Row({ meta: mk(10.1) }), /Value too large/);

    assert.deepEqual(
      [...new Row({ nums: [0, 2.5, 1000] }).nums],
      [0, 2.5, 1000],
    );
    assert.throws(() => new Row({ nums: [-1] }), /Value too small/);

    assert.equal(new Row({ score: 10 }).score, 10);
    assert.equal(new Row({ score: -999 }).score, -999);
    assert.throws(() => new Row({ score: 11 }), /Value too large/);
  } finally {
    cleanup();
  }
});

test("string lengths count UTF-16 code units and enums reject other values", async () => {
  const { Row, cleanup } = await loadRow();
  try {
    // One astral emoji is two UTF-16 code units, so it satisfies (2..2).
    assert.equal("😀".length, 2);
    assert.equal(new Row({ emoji: "😀" }).emoji, "😀");
    assert.throws(() => new Row({ emoji: "x" }), /Value too small/);
    assert.throws(() => new Row({ emoji: "abc" }), /Value too large/);

    const mk = (tags: string[]) => ({ theme: "light", retries: 1, tags });
    assert.deepEqual(
      [...new Row({ meta: mk(["ab", "abc"]) }).meta.tags],
      ["ab", "abc"],
    );
    assert.throws(() => new Row({ meta: mk([""]) }), /Value too small/);
    assert.throws(() => new Row({ meta: mk(["abcd"]) }), /Value too large/);

    assert.throws(
      () => new Row({ meta: { theme: "blue", retries: 1 } }),
      /Invalid value/,
    );
  } finally {
    cleanup();
  }
});

test("global and local named shapes validate at every featured site", async () => {
  const { Row, cleanup } = await loadRow();
  try {
    const row = new Row({
      shipping: { city: "Kigali", zip: "dropped" },
      profile: {
        billing: { city: "Huye" },
        previous: [{ city: "Rubavu", country: "RW" }],
      },
      localRef: { home: { x: 1, y: 2 } },
    });
    assert.equal(row.shipping.city, "Kigali");
    assert.equal(row.shipping.zip, undefined);
    assert.equal(row.profile.billing.city, "Huye");
    assert.equal(row.profile.previous[0].city, "Rubavu");
    assert.equal(row.localRef.home.y, 2);

    // The global shape applies wherever featured: missing city fails at
    // the owner, nested, and in array items alike.
    assert.throws(() => new Row({ shipping: {} }), /Missing required property/);
    assert.throws(
      () => new Row({ profile: { billing: {}, previous: [] } }),
      /Missing required property/,
    );
    assert.throws(
      () => new Row({ profile: { billing: { city: "x" }, previous: [{}] } }),
      /Missing required property/,
    );
    assert.throws(
      () => new Row({ localRef: { home: { x: 1, y: "two" } } }),
      /Invalid type/,
    );
  } finally {
    cleanup();
  }
});

test("Json[] annotations describe each item", async () => {
  const { Row, cleanup } = await loadRow();
  try {
    const row = new Row({ tagsList: [["a", "b"], []] });
    assert.deepEqual(
      [...row.tagsList].map((item: any) => [...item]),
      [["a", "b"], []],
    );
    assert.throws(() => new Row({ tagsList: [[1]] }), /Invalid type/);
    assert.throws(
      () => new Row({ tagsList: ["not-an-array"] }),
      /Invalid type/,
    );
  } finally {
    cleanup();
  }
});
