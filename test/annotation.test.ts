import test from "node:test";
import assert from "node:assert/strict";
import {
  compileAnnotations,
  extractAnnotations,
  type JsonFieldRef,
} from "../src/annotation";

function userSchema(body: string): string {
  return `model User {\n  id String @id\n${body}}\n`;
}

/** Compile a single `meta Json?` annotation on User and return its fragment. */
function compileOne(fieldBody: string, field = "meta"): string {
  const source = userSchema(fieldBody);
  const result = compileAnnotations(source, [{ model: "User", field }]);
  return result.get("User")!.get(field)!;
}

function meta(block: string, type = "Json?"): string {
  const lines = block
    .split("\n")
    .map((l) => `  /// ${l}`)
    .join("\n");
  return `${lines}\n  meta ${type}\n`;
}

function expectFieldError(fn: () => unknown, fieldKey: string, expected: RegExp): void {
  assert.throws(fn, (error: Error) => {
    assert.match(error.message, new RegExp(`^Json field "${fieldKey.replace(".", "\\.")}": `));
    assert.match(error.message, expected);
    return true;
  });
}

test("compiles the spec example object with nested entries and constraints", () => {
  const fragment = compileOne(
    meta(`@mc
keys:
  tags?: string[]
  preferences:
    theme: string("light", "dark")
    maxRetries: number(0..10)`),
  );
  assert.equal(
    fragment,
    'type: Object, keys: { "tags": { type: Array, values: { type: String }, optional: true }, "preferences": { type: Object, keys: { "theme": { type: String, enum: ["light","dark"] }, "maxRetries": { type: Number, min: 0, max: 10 } } } }',
  );
});

test("compiles empty objects, quoted keys, and nested arrays", () => {
  assert.equal(compileOne(meta(`@mc\nkeys: {}`)), "type: Object, keys: {}");
  assert.equal(
    compileOne(
      meta(`@mc
keys:
  "content-type": string
  matrix: string[][]`),
    ),
    'type: Object, keys: { "content-type": { type: String }, "matrix": { type: Array, values: { type: Array, values: { type: String } } } }',
  );
});

test("compiles array and bare scalar roots with open and exact ranges", () => {
  assert.equal(
    compileOne(meta(`@mc\nvalues: number(0..10)[]`)),
    "type: Array, values: { type: Array, values: { type: Number, min: 0, max: 10 } }",
  );
  assert.equal(
    compileOne(meta(`@mc\nnumber(-10.5..)`)),
    "type: Number, min: -10.5",
  );
  assert.equal(
    compileOne(meta(`@mc\nnumber(..99.5)`)),
    "type: Number, max: 99.5",
  );
  assert.equal(
    compileOne(meta(`@mc\nnumber(5..5)`)),
    "type: Number, min: 5, max: 5",
  );
  assert.equal(
    compileOne(meta(`@mc\nstring(1..80)`)),
    "type: String, min: 1, max: 80",
  );
});

test("compiles string and number enum lists with optional whitespace", () => {
  assert.equal(
    compileOne(meta(`@mc\nstring( "light" , "dark" )`)),
    'type: String, enum: ["light","dark"]',
  );
  assert.equal(
    compileOne(meta(`@mc\nnumber(1, 2, 3)`)),
    "type: Number, enum: [1,2,3]",
  );
  assert.equal(
    compileOne(meta(`@mc\nstring("only")`)),
    'type: String, enum: ["only"]',
  );
});

test("local definitions select the owner root or an array selector", () => {
  const owner = compileOne(
    meta(`@mc
@mc.define root
keys:
  theme: string("light", "dark")`),
  );
  assert.equal(
    owner,
    'type: Object, keys: { "theme": { type: String, enum: ["light","dark"] } }',
  );

  const arrayOwner = compileOne(
    meta(`@mc
@mc.define root
keys:
  theme: string("light", "dark")
values: root`),
  );
  assert.equal(
    arrayOwner,
    'type: Array, values: { type: Object, keys: { "theme": { type: String, enum: ["light","dark"] } } }',
  );

  const scalarLocal = compileOne(
    meta(`@mc
@mc.define score
number(0..10)
keys:
  best: score`),
  );
  assert.equal(
    scalarLocal,
    'type: Object, keys: { "best": { type: Number, min: 0, max: 10 } }',
  );
});

test("global definitions are featured in other fields, including before the owner", () => {
  const featuredSource = `model User {
  id String @id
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
  shipping Json
}
`;
  const result = compileAnnotations(featuredSource, [
    { model: "User", field: "profile" },
    { model: "User", field: "shipping" },
  ]);

  const address =
    'type: Object, keys: { "city": { type: String }, "country": { type: String, optional: true } }';
  assert.equal(result.get("User")!.get("shipping"), address);
  assert.equal(
    result.get("User")!.get("profile"),
    `type: Object, keys: { "billing": { ${address} }, "previous": { type: Array, values: { ${address} } } }`,
  );

  // A global can also be a whole root elsewhere.
  const rootSource = `model User {
  id String @id
  /// @mc
  /// @mc.define Address
  /// keys:
  ///   city: string
  shipping Json
  /// @mc
  /// Address
  billing Json
}
`;
  const roots = compileAnnotations(rootSource, [
    { model: "User", field: "shipping" },
    { model: "User", field: "billing" },
  ]);
  assert.equal(
    roots.get("User")!.get("billing"),
    'type: Object, keys: { "city": { type: String } }',
  );
});

test("@modelcore alias and ordinary doc lines before @mc are accepted", () => {
  const fragment = compileOne(
    `  /// free-form documentation
  /// more prose
  /// @modelcore
  /// values: boolean[]
  meta Json?
`,
  );
  assert.equal(fragment, "type: Array, values: { type: Array, values: { type: Boolean } }");
});

test("extraction preserves annotation-relative line numbers and handles CRLF", () => {
  const source = userSchema(
    "  /// prose\r\n  /// @mc\r\n  /// keys:\r\n  ///\r\n  ///   theme: string\r\n  meta Json?\r\n",
  );
  const [ann] = extractAnnotations(source);
  assert.equal(ann.model, "User");
  assert.equal(ann.field, "meta");
  assert.equal(ann.prismaType, "Json");
  assert.deepEqual(
    ann.lines.map((l) => [l.line, l.text]),
    [
      [1, "@mc"],
      [2, "keys:"],
      [3, ""],
      [4, "  theme: string"],
    ],
  );
  assert.equal(
    compileAnnotations(source, [{ model: "User", field: "meta" }]).get("User")!.get("meta"),
    'type: Object, keys: { "theme": { type: String } }',
  );
});

test("missing annotation and annotation on a non-Json field are errors", () => {
  expectFieldError(
    () => compileAnnotations(userSchema("  meta Json?\n"), [{ model: "User", field: "meta" }]),
    "User.meta",
    /no @mc annotation/,
  );

  expectFieldError(
    () =>
      compileAnnotations(
        userSchema("  /// @mc\n  /// string\n  name String?\n  meta Json?\n"),
        [{ model: "User", field: "meta" }],
      ),
    "User.name",
    /@mc annotation on non-Json field "User\.name" \(String\)/,
  );

  // A blank line between the doc block and the field detaches it.
  expectFieldError(
    () =>
      compileAnnotations(
        userSchema("  /// @mc\n  /// string\n\n  meta Json?\n"),
        [{ model: "User", field: "meta" }],
      ),
    "User.meta",
    /no @mc annotation/,
  );
});

test("root-form errors: mixed roots, missing root, ambiguous defines, reserved names", () => {
  expectFieldError(
    () =>
      compileOne(
        meta(`@mc
keys:
  theme: string
values: string[]`),
      ),
    "User.meta",
    /multiple root forms/,
  );

  expectFieldError(() => compileOne(meta("@mc")), "User.meta", /no root form/);

  expectFieldError(
    () =>
      compileOne(
        meta(`@mc
@mc.define first
string
@mc.define second
number`),
      ),
    "User.meta",
    /multiple definitions with no root selector/,
  );

  expectFieldError(
    () =>
      compileOne(
        meta(`@mc
@mc.define string
boolean`),
      ),
    "User.meta",
    /definition name "string" is reserved/,
  );

  expectFieldError(
    () => compileOne(meta("@mc\nkeys: {}\nkeys: {}")),
    "User.meta",
    /multiple root forms/,
  );

  expectFieldError(
    () =>
      compileOne(
        meta(`@mc
keys:
  best: score
@mc.define score
number(0..10)`),
      ),
    "User.meta",
    /@mc\.define must appear before the root form/,
  );
});

test("layout errors: commas, tabs, misaligned dedents, typeless entries", () => {
  expectFieldError(
    () =>
      compileOne(
        meta(`@mc
keys:
  tags?: string[],`),
      ),
    "User.meta",
    /unexpected token ","/,
  );

  expectFieldError(
    () =>
      compileOne(
        "  /// @mc\n  /// keys:\n  ///\ttheme: string\n  meta Json?\n",
      ),
    "User.meta",
    /tabs are not allowed/,
  );

  expectFieldError(
    () =>
      compileOne(
        meta(`@mc
keys:
  preferences:
    theme: string
   maxRetries: number`),
      ),
    "User.meta",
    /misaligned indentation/,
  );

  expectFieldError(
    () =>
      compileOne(
        meta(`@mc
keys:
  preferences:`),
      ),
    "User.meta",
    /entry "preferences" has no type/,
  );

  expectFieldError(
    () => compileOne(meta("@mc\nkeys:\ntheme: string")),
    "User.meta",
    /expected indented entries under "keys:"/,
  );
});

test("key and type errors: duplicates, unknown types, inline objects", () => {
  expectFieldError(
    () =>
      compileOne(
        meta(`@mc
keys:
  theme: string
  "theme": string`),
      ),
    "User.meta",
    /duplicate key "theme" at theme \(annotation line 4\)/,
  );

  expectFieldError(
    () => compileOne(meta("@mc\nint")),
    "User.meta",
    /undefined named type "int" \(lowercase names are local to this annotation\)/,
  );

  expectFieldError(
    () => compileOne(meta("@mc\nobject { theme: string }")),
    "User.meta",
    /unexpected token "\{"/,
  );

  expectFieldError(
    () =>
      compileOne(
        meta(`@mc
keys:
  prefs: object{ theme: string }`),
      ),
    "User.meta",
    /at prefs\.theme|unexpected token|unknown type "object"/,
  );
});

test("constraint errors: bounds, mixing, applicability, literals, numbers", () => {
  for (const [annotation, expected] of [
    ["number(..)", /range \(\.\.\) must have at least one bound/],
    ["number(10..0)", /minimum 10 cannot exceed maximum 0/],
    ["number(1..5, 7)", /cannot mix a range and an enum list/],
    ["boolean(true)", /constraints are not supported on boolean/],
    ["string(1, 2)", /enum values must match type "string"/],
    ['number("a")', /enum values must match type "number"/],
    ['string("a", "a")', /duplicate enum literal "a"/],
    ["number()", /empty constraint/],
    ["number(NaN)", /invalid enum literal "NaN"/],
    ["number(Infinity)", /invalid enum literal "Infinity"/],
    ["number(1.)", /invalid enum literal "1\."/],
    ['string("a" | "b")', /invalid enum literal/],
    ["string(1.5..2)", /string length bounds must be non-negative integers/],
    ["string[] (1..2)", /unexpected token "\(/],
  ] as Array<[string, RegExp]>) {
    expectFieldError(
      () => compileOne(meta(`@mc\n${annotation}`)),
      "User.meta",
      expected,
    );
  }

  expectFieldError(
    () =>
      compileOne(
        meta(`@mc
keys:
  name: string(-1..5)`),
      ),
    "User.meta",
    /at name \(annotation line 3\)|string length bounds/,
  );
  expectFieldError(
    () => compileOne(meta("@mc\nnumber(1. ..5)")),
    "User.meta",
    /invalid range bound/,
  );
});

test("named-type errors: undefined, case scope, duplicates, inside definitions", () => {
  expectFieldError(
    () =>
      compileOne(
        meta(`@mc
keys:
  billing: Missing`),
      ),
    "User.meta",
    /undefined named type "Missing" \(uppercase names are schema-global\) at billing \(annotation line 3\)/,
  );

  const wrongCase = `model User {
  id String @id
  /// @mc
  /// @mc.define Address
  /// keys:
  ///   city: string
  shipping Json
  /// @mc
  /// keys:
  ///   billing: address
  profile Json
}
`;
  expectFieldError(
    () =>
      compileAnnotations(wrongCase, [
        { model: "User", field: "shipping" },
        { model: "User", field: "profile" },
      ]),
    "User.profile",
    /undefined named type "address" \(lowercase names are local to this annotation\); did you mean "Address"\? case determines scope/,
  );

  expectFieldError(
    () =>
      compileOne(
        meta(`@mc
@mc.define root
keys:
  theme: string
@mc.define root
keys:
  other: string
values: string[]`),
      ),
    "User.meta",
    /duplicate definition "root"/,
  );

  const duplicateGlobal = `model User {
  id String @id
  /// @mc
  /// @mc.define Address
  /// keys:
  ///   city: string
  shipping Json
}
model Post {
  id String @id
  /// @mc
  /// @mc.define Address
  /// keys:
  ///   town: string
  location Json
}
`;
  expectFieldError(
    () =>
      compileAnnotations(duplicateGlobal, [
        { model: "User", field: "shipping" },
        { model: "Post", field: "location" },
      ]),
    "Post.location",
    /duplicate global definition "Address" \(already defined by "User\.shipping"\)/,
  );

  expectFieldError(
    () =>
      compileOne(
        meta(`@mc
@mc.define Address
keys:
  home: Other
shipping: Address`),
      ),
    "User.meta",
    /named type "Other" is not allowed inside a definition/,
  );

  expectFieldError(
    () =>
      compileOne(
        meta(`@mc
keys:
  billing: Address(1..2)`),
      ),
    "User.meta",
    /constraints do not apply to named type "Address"/,
  );
});

test("multiple directives and multiple annotations on one field are rejected", () => {
  expectFieldError(
    () => compileOne(meta("@mc\nstring\n@mc\nnumber")),
    "User.meta",
    /multiple @mc directives in one annotation \(annotation line 3\)/,
  );

  expectFieldError(
    () =>
      compileAnnotations(
        `model User {
  /// @mc
  /// string
  meta Json?
  /// @mc
  /// number
  meta Json?
}
`,
        [{ model: "User", field: "meta" }],
      ),
    "User.meta",
    /multiple @mc annotations on one field/,
  );
});

test("unused definitions are allowed and name scope is case-sensitive", () => {
  const unused = compileOne(
    meta(`@mc
@mc.define unused
number(0..1)
string`),
  );
  assert.equal(unused, "type: String");

  const fragment = compileOne(
    meta(`@mc
@mc.define Root
keys:
  upper: string
@mc.define root
keys:
  lower: string
keys:
  a: Root
  b: root`),
  );
  assert.equal(
    fragment,
    'type: Object, keys: { "a": { type: Object, keys: { "upper": { type: String } } }, "b": { type: Object, keys: { "lower": { type: String } } } }',
  );
});

test("scalar-like words are ordinary named types unless they are scalar keywords", () => {
  const fragment = compileOne(
    meta(`@mc
@mc.define int
number(0..10)
keys:
  count: int`),
  );
  assert.equal(
    fragment,
    'type: Object, keys: { "count": { type: Number, min: 0, max: 10 } }',
  );
});

test("braces inside string defaults do not end the model scan", () => {
  const source = `model User {
  id String @id @default("{")
  /// @mc
  /// string
  meta Json?
}
model Post {
  id String @id
  /// @mc
  /// number
  score Json?
}
`;
  const result = compileAnnotations(source, [
    { model: "User", field: "meta" },
    { model: "Post", field: "score" },
  ]);
  assert.equal(result.get("User")!.get("meta"), "type: String");
  assert.equal(result.get("Post")!.get("score"), "type: Number");
});

test("a Json[] field compiles its annotation as the item shape", () => {
  const fragment = compileOne(meta("@mc\nkeys:\n  theme: string", "Json[]"));
  assert.equal(fragment, 'type: Object, keys: { "theme": { type: String } }');
});

test("errors carry the nested path and annotation line", () => {
  expectFieldError(
    () =>
      compileOne(
        meta(`@mc
keys:
  preferences:
    maxRetries: number(10..0)`),
      ),
    "User.meta",
    /at preferences\.maxRetries \(annotation line 4\)/,
  );
});
