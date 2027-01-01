import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";

type Manifest = ReturnType<typeof baseManifest>;

function baseManifest(outputDir: string, schemaPath: string) {
  return {
    schemaPath,
    generator: {
      name: "modelcore",
      output: { value: outputDir, fromEnvVar: null },
      config: {},
    },
    dmmf: {
      datamodel: {
        enums: [],
        models: [
          {
            name: "User",
            fields: [
              {
                name: "id",
                kind: "scalar",
                isList: false,
                isRequired: true,
                isUnique: true,
                isId: true,
                isUpdatedAt: false,
                type: "String",
                relationName: null,
                relationFromFields: null,
                relationToFields: null,
                default: { name: "uuid", args: [] },
              },
              {
                name: "meta",
                kind: "scalar",
                isList: false,
                isRequired: false,
                isUnique: false,
                isId: false,
                isUpdatedAt: false,
                type: "Json",
                relationName: null,
                relationFromFields: null,
                relationToFields: null,
                default: null,
              },
            ],
          },
        ],
      },
    },
    version: "test",
  };
}

function createProject(schemaBody: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pmc-generator-"));
  const schemaDir = path.join(root, "prisma");
  fs.mkdirSync(schemaDir, { recursive: true });
  const schemaPath = path.join(schemaDir, "schema.prisma");
  fs.writeFileSync(schemaPath, schemaBody);
  const outputDir = path.join(root, "generated");
  const manifest: Manifest = baseManifest(outputDir, schemaPath);
  const manifestPath = path.join(root, "manifest.json");
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  return { root, schemaDir, schemaPath, outputDir, manifest, manifestPath };
}

function rewriteManifest(project: ReturnType<typeof createProject>): void {
  fs.writeFileSync(project.manifestPath, JSON.stringify(project.manifest));
}

function runGenerator(args: string[], input?: string) {
  return spawnSync(
    process.execPath,
    ["--import", "tsx", path.join(process.cwd(), "src", "generator.ts"), ...args],
    { cwd: process.cwd(), encoding: "utf-8", input },
  );
}

const META_SCHEMA = `model User {
  id String @id
  /// @mc
  /// keys:
  ///   theme: string("light", "dark")
  ///   retries?: number(0..10)
  meta Json?
}
`;

test("generation without Json fields needs no annotations", () => {
  const project = createProject(`model User {
  id String @id
}
`);
  try {
    project.manifest.dmmf.datamodel.models[0].fields =
      project.manifest.dmmf.datamodel.models[0].fields.filter((f) => f.name !== "meta");
    rewriteManifest(project);

    const result = runGenerator([`--generator-json=${project.manifestPath}`]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.existsSync(path.join(project.outputDir, "User.ts")), true);
  } finally {
    fs.rmSync(project.root, { recursive: true, force: true });
  }
});

test("legacy generator writes annotated Json fields and omits PrismaJson", () => {
  const project = createProject(META_SCHEMA);
  try {
    const result = runGenerator([`--generator-json=${project.manifestPath}`]);
    assert.equal(result.status, 0, result.stderr);

    const userCode = fs.readFileSync(path.join(project.outputDir, "User.ts"), "utf-8");
    assert.match(
      userCode,
      /meta: \{ type: Object, keys: \{ "theme": \{ type: String, enum: \["light","dark"\] \}, "retries": \{ type: Number, min: 0, max: 10, optional: true \} \}, optional: true \},/,
    );

    const scalarsCode = fs.readFileSync(path.join(project.outputDir, "PrismaScalars.ts"), "utf-8");
    assert.doesNotMatch(scalarsCode, /PrismaJson/);
  } finally {
    fs.rmSync(project.root, { recursive: true, force: true });
  }
});

test("Json[] fields wrap the annotation as the item shape", () => {
  const project = createProject(META_SCHEMA.replace("meta Json?", "meta Json[]"));
  try {
    project.manifest.dmmf.datamodel.models[0].fields.find((f) => f.name === "meta")!.isList = true;
    rewriteManifest(project);

    const result = runGenerator([`--generator-json=${project.manifestPath}`]);
    assert.equal(result.status, 0, result.stderr);

    const userCode = fs.readFileSync(path.join(project.outputDir, "User.ts"), "utf-8");
    assert.ok(
      userCode.includes(
        'meta: { type: Array, optional: true, values: { type: Object, keys: { "theme": { type: String, enum: ["light","dark"] }',
      ),
      userCode,
    );
  } finally {
    fs.rmSync(project.root, { recursive: true, force: true });
  }
});

test("global definitions inline at use sites in generated output", () => {
  const project = createProject(`model User {
  id String @id
  /// @mc
  /// @mc.define Address
  /// keys:
  ///   city: string
  shipping Json
  /// @mc
  /// keys:
  ///   billing: Address
  ///   previous: Address[]
  profile Json
}
`);
  try {
    const metaField = project.manifest.dmmf.datamodel.models[0].fields.find((f) => f.name === "meta")!;
    Object.assign(metaField, { name: "shipping" });
    const profileField = { ...metaField, name: "profile", isRequired: true };
    project.manifest.dmmf.datamodel.models[0].fields.push(profileField);
    rewriteManifest(project);

    const result = runGenerator([`--generator-json=${project.manifestPath}`]);
    assert.equal(result.status, 0, result.stderr);

    const userCode = fs.readFileSync(path.join(project.outputDir, "User.ts"), "utf-8");
    const address = 'type: Object, keys: { "city": { type: String } }';
    assert.ok(userCode.includes(`shipping: { ${address}, optional: true }`), userCode);
    assert.ok(
      userCode.includes(`profile: { type: Object, keys: { "billing": { ${address} }`),
      userCode,
    );
    assert.doesNotMatch(userCode, /type: Address/);
  } finally {
    fs.rmSync(project.root, { recursive: true, force: true });
  }
});

test("generation fails before touching output when an annotation is missing", () => {
  const project = createProject(`model User {
  id String @id
  meta Json?
}
`);
  try {
    fs.mkdirSync(project.outputDir, { recursive: true });
    const oldFile = path.join(project.outputDir, "User.ts");
    fs.writeFileSync(oldFile, "// Auto-generated by prisma-modelcore\n// old output\n");

    const result = runGenerator([`--generator-json=${project.manifestPath}`]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Json field "User\.meta": no @mc annotation/);
    assert.equal(fs.readFileSync(oldFile, "utf-8"), "// Auto-generated by prisma-modelcore\n// old output\n");
  } finally {
    fs.rmSync(project.root, { recursive: true, force: true });
  }
});

test("generation fails clearly when the manifest has no schemaPath", () => {
  const project = createProject(META_SCHEMA);
  try {
    delete (project.manifest as { schemaPath?: string }).schemaPath;
    rewriteManifest(project);

    const result = runGenerator([`--generator-json=${project.manifestPath}`]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Json field "User\.meta": no @mc annotation \(generator manifest has no schemaPath\)/);
  } finally {
    fs.rmSync(project.root, { recursive: true, force: true });
  }
});

test("an annotation on a non-Json field fails generation", () => {
  const project = createProject(`model User {
  id String @id
  /// @mc
  /// string
  name String?
  /// @mc
  /// keys: {}
  meta Json?
}
`);
  try {
    project.manifest.dmmf.datamodel.models[0].fields.splice(1, 0, {
      name: "name",
      kind: "scalar",
      isList: false,
      isRequired: false,
      isUnique: false,
      isId: false,
      isUpdatedAt: false,
      type: "String",
      relationName: null,
      relationFromFields: null,
      relationToFields: null,
      default: null,
    });
    rewriteManifest(project);

    const result = runGenerator([`--generator-json=${project.manifestPath}`]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Json field "User\.name": @mc annotation on non-Json field "User\.name" \(String\)/);
    assert.equal(fs.existsSync(path.join(project.outputDir, "User.ts")), false);
  } finally {
    fs.rmSync(project.root, { recursive: true, force: true });
  }
});

test("preflight still rejects annotations on non-Json fields when no Json fields exist", () => {
  const project = createProject(`model User {
  id String @id
  /// @mc
  /// string
  name String?
}
`);
  try {
    const fields = project.manifest.dmmf.datamodel.models[0].fields;
    const nameField = fields.find((f) => f.name === "meta")!;
    Object.assign(nameField, { name: "name", type: "String" });

    const result = runGenerator([`--generator-json=${project.manifestPath}`]);
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /Json field "User\.name": @mc annotation on non-Json field "User\.name" \(String\)/,
    );
    assert.equal(fs.existsSync(project.outputDir), false);
  } finally {
    fs.rmSync(project.root, { recursive: true, force: true });
  }
});

test("JSON-RPC generation errors are returned as JSON-RPC error responses", () => {
  const project = createProject(`model User {
  id String @id
  /// @mc
  /// keys:
  ///   retries: number(10..0)
  meta Json?
}
`);
  try {
    const request = JSON.stringify({
      jsonrpc: "2.0",
      id: 7,
      method: "generate",
      params: project.manifest,
    });
    const result = runGenerator([], `${request}\n`);

    assert.equal(result.status, 1);
    const responseLine = result.stderr.trim().split("\n").pop();
    assert.ok(responseLine);
    const response = JSON.parse(responseLine);
    assert.equal(response.jsonrpc, "2.0");
    assert.equal(response.id, 7);
    assert.equal(response.error.code, -32000);
    assert.match(
      response.error.message,
      /Json field "User\.meta": range minimum 10 cannot exceed maximum 0 at retries \(annotation line 3\)/,
    );
  } finally {
    fs.rmSync(project.root, { recursive: true, force: true });
  }
});
