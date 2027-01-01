import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";
import {
  loadFieldSchemas,
  translateFieldSchema,
} from "../src/field-schemas";
import { generateModel, type PrismaField } from "../src/parser";

function field(name: string, type: string, extra: Partial<PrismaField> = {}): PrismaField {
  return { name, type, isArray: false, required: true, isRelation: false, relationField: null, attributes: {}, ...extra };
}

function tempSchemas(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmc-field-schemas-"));
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), content);
  }
  return dir;
}

test("translates nested JSON Schema objects, arrays and constraints to ModelCore config", () => {
  const fragment = translateFieldSchema(
    {
      $schema: "../../node_modules/prisma-modelcore/schema/field-schemas.schema.json",
      title: "User metadata",
      type: "object",
      required: ["preferences"],
      properties: {
        preferences: {
          type: "object",
          required: ["theme"],
          properties: {
            theme: { type: "string", enum: ["light", "dark"] },
            maxRetries: { type: "number", minimum: 0, maximum: 10 },
          },
        },
        tags: { type: "array", items: { type: "string" } },
      },
    },
    "User.meta",
  );

  assert.equal(
    fragment,
    'type: Object, keys: { "preferences": { type: Object, keys: { "theme": { type: String, enum: ["light","dark"] }, "maxRetries": { type: Number, min: 0, max: 10, optional: true } } }, "tags": { type: Array, values: { type: String }, optional: true } }',
  );
});

test("translates string and array bounds and empty/primitive schemas", () => {
  assert.equal(
    translateFieldSchema(
      { type: "string", minLength: 2, maxLength: 8 },
      "User.name",
    ),
    "type: String, min: 2, max: 8",
  );
  assert.equal(
    translateFieldSchema(
      { type: "array", minItems: 1, maxItems: 3, items: { type: "boolean" } },
      "User.flags",
    ),
    "type: Array, min: 1, max: 3, values: { type: Boolean }",
  );
  assert.equal(
    translateFieldSchema(
      { type: "object", properties: {} },
      "User.meta",
    ),
    "type: Object, keys: {}",
  );
});

test("rejects invalid schemas with field-specific errors", () => {
  const cases: Array<[unknown, RegExp]> = [
    [[], /schema must be a JSON object/],
    [{ type: "object", properties: {}, oneOf: [] }, /unknown keyword "oneOf"/],
    [{ type: "string", minimum: 1 }, /keyword "minimum" is not valid for type "string"/],
    [{ type: "number", minimum: "0" }, /"minimum" must be a finite number/],
    [{ type: "number", minimum: 5, maximum: 2 }, /"minimum" cannot exceed "maximum"/],
    [{ type: "string", enum: ["a", null] }, /JSON null is not supported by ModelCore/],
    [{ type: "array", items: { type: "null" } }, /JSON null is not supported by ModelCore.* at items/],
    [{ type: ["string", "null"] }, /JSON null is not supported by ModelCore/],
    [{ type: ["string", "number"] }, /"type" must be a single string/],
    [{ type: "integer" }, /unsupported type "integer" \(use "number"\)/],
    [{ type: "object" }, /"properties" is required for type "object"/],
    [{ type: "object", properties: {}, required: ["missing"] }, /required key "missing" is not listed in "properties"/],
    [{ type: "array" }, /"items" is required for type "array"/],
    [{ type: "array", items: [{ type: "string" }] }, /tuple items are not supported/],
  ];

  for (const [schema, expected] of cases) {
    assert.throws(
      () => translateFieldSchema(schema, "User.meta"),
      (error: Error) => {
        assert.match(error.message, /^Json field "User\.meta": /);
        assert.match(error.message, expected);
        return true;
      },
    );
  }
});

test("loads Model.field.json files and requires coverage of every Json field", () => {
  const dir = tempSchemas({
    "User.meta.json": JSON.stringify({ type: "object", properties: {} }),
    "Post.payload.json": JSON.stringify({ type: "string" }),
  });
  try {
    const loaded = loadFieldSchemas(dir, [
      { model: "User", field: "meta" },
      { model: "Post", field: "payload" },
    ]);
    assert.equal(loaded.get("User")?.get("meta"), "type: Object, keys: {}");
    assert.equal(loaded.get("Post")?.get("payload"), "type: String");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("missing, stale and malformed schema files fail before generation", () => {
  {
    const dir = tempSchemas({});
    try {
      assert.throws(
        () => loadFieldSchemas(dir, [{ model: "User", field: "meta" }]),
        /Json field "User\.meta": no schema configured \(expected User\.meta\.json/,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  {
    const dir = tempSchemas({
      "User.meta.json": JSON.stringify({ type: "object", properties: {} }),
      "Old.value.json": JSON.stringify({ type: "string" }),
    });
    try {
      assert.throws(
        () => loadFieldSchemas(dir, [{ model: "User", field: "meta" }]),
        /Field schema "Old\.value\.json" does not match a Json field/,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  {
    const dir = tempSchemas({ "meta.json": "{}" });
    try {
      assert.throws(
        () => loadFieldSchemas(dir, [{ model: "User", field: "meta" }]),
        /expected "Model\.field\.json"/,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  {
    const dir = tempSchemas({ "User.meta.json": "{not json" });
    try {
      assert.throws(
        () => loadFieldSchemas(dir, [{ model: "User", field: "meta" }]),
        /Json field "User\.meta": invalid JSON in User\.meta\.json/,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("generateModel requires a schema for every Json field", () => {
  assert.throws(
    () =>
      generateModel(
        { name: "User", fields: [field("meta", "Json")] },
        [],
      ),
    /Json field "User\.meta" requires an @mc annotation/,
  );
});

test("generated Json field schemas validate nested values and lists at runtime", async () => {
  const schemas = {
    meta: translateFieldSchema(
      {
        type: "object",
        required: ["preferences"],
        properties: {
          preferences: {
            type: "object",
            required: ["theme", "maxRetries"],
            properties: {
              theme: { type: "string", enum: ["light", "dark"] },
              maxRetries: { type: "number", minimum: 0, maximum: 10 },
            },
          },
          tags: {
            type: "array",
            minItems: 1,
            items: { type: "string", minLength: 2 },
          },
        },
      },
      "GeneratedRow.meta",
    ),
    tags: translateFieldSchema({ type: "string" }, "GeneratedRow.tags"),
  };

  const dir = fs.mkdtempSync(path.join(__dirname, ".tmp-field-schema-"));
  const file = path.join(dir, "GeneratedRow.ts");
  try {
    fs.writeFileSync(
      file,
      generateModel(
        {
          name: "GeneratedRow",
          fields: [
            field("meta", "Json", { required: false }),
            field("tags", "Json", { isArray: true, required: false }),
          ],
        },
        [],
        schemas,
      ),
    );

    const mod = await import(pathToFileURL(file).href);
    const row = new mod.GeneratedRow({
      meta: {
        preferences: {
          theme: "dark",
          maxRetries: 3,
          extra: "dropped",
        },
        tags: ["ab"],
      },
      tags: ["one", "two"],
    });

    assert.equal(row.meta.preferences.theme, "dark");
    assert.equal(row.meta.preferences.extra, undefined);
    assert.deepEqual([...row.meta.tags], ["ab"]);
    assert.deepEqual([...row.tags], ["one", "two"]);

    assert.throws(
      () =>
        new mod.GeneratedRow({
          meta: { preferences: { theme: "blue", maxRetries: 3 } },
        }),
      /Invalid value/,
    );
    assert.throws(
      () =>
        new mod.GeneratedRow({
          meta: { preferences: { theme: "dark", maxRetries: 11 } },
        }),
      /Value too large/,
    );
    assert.throws(
      () =>
        new mod.GeneratedRow({
          meta: { preferences: { maxRetries: 3 } },
        }),
      /Missing required property/,
    );
    assert.throws(
      () =>
        new mod.GeneratedRow({
          meta: {
            preferences: { theme: "dark", maxRetries: 3 },
            tags: ["x"],
          },
        }),
      /Value too small/,
    );
    assert.throws(
      () =>
        new mod.GeneratedRow({
          meta: {
            preferences: { theme: "dark", maxRetries: 3 },
            tags: [],
          },
        }),
      /Value too small/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
