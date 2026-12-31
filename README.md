# A Prisma extension for ModelCore

**Runtime entity integrity for your Prisma models.**  
Bridges [Prisma](https://prisma.io) with [ModelCore](https://github.com/bufferpunk/modelcore) so your entities stay validated from the database to the UI and back.

```
npm install prisma-modelcore @bufferpunk/modelcore @prisma/client
```

---

## What it does

One Prisma client.

- **Hydrates** on reads — results become modelcore instances. Validated and continuously enforced.
- **Updates** (`update`, `updateMany`, `upsert`) — always field-validated via `runValidate`. Partial data, full safety.
- **Creates** — pass a ModelCore instance or a plain object. Both work. The instance IS the data.
- **No flag** — zero overhead. Plain Prisma.

```
Reads:
  prisma.user.findMany()                         → plain objects
  prisma.user.findMany({ hydrate: true })         → ModelCore instances

Updates (always validated per field):
  prisma.user.update({ where: { id: 1 }, data: { name: 'Bob' } })
  // name checked against schema — type, min, max, enum, ...

Creates:
  prisma.user.create({ data: User.createFrom({ name: 'Alice' }) })
  prisma.user.create({ data: { name: 'Alice' } })
  // both work — ModelCore instances are clean data, no conversion needed
```

---

## Quick start

### 1. Add the generator to your Prisma schema

```prisma
generator modelcore {
  provider     = "prisma-modelcore"
  fieldSchemas = "./field-schemas"
}
```

Then run `prisma generate`. The generator reads the DMMF directly and writes ModelCore classes alongside your Prisma client:

```
prisma/
└── field-schemas/    # one schema per Json field (see below)
    └── User.meta.json

src/models/generated/
├── index.ts          # exports all models + `registry` object
├── User.ts
├── Post.ts
├── Role.ts           # Prisma enums become TS enums
└── etc...
```

`fieldSchemas` is resolved relative to the `schema.prisma` directory. It is only required when the Prisma schema has a `Json` field.

### 2. Wire up

```ts
import { PrismaClient } from '@prisma/client'
import { modelcoreExtension } from 'prisma-modelcore'
import { registry } from './models/generated'

const prisma = new PrismaClient().$extends(modelcoreExtension(registry))
```

### 3. Reads

```ts
// Plain — zero overhead
const users = await prisma.user.findMany()

// Hydrated — results are ModelCore instances
const users = await prisma.user.findMany({
  hydrate: true,
  include: { posts: true },
})

users[0].name            // "Alice"
users[0].name = 'Bob'    // validated by ModelCore — type, min, max, enum, ...

// Relations are recursively constructed via coercion in the schema
users[0].posts[0]        // Post ModelCore instance — validated on construction
users[0].posts[0].title  // String, validated
```

### 4. Creates

```ts
import { User } from './models/generated'

// ModelCore instance — works directly, no conversion needed
const user = new User({ name: 'Alice', email: 'alice@test.com' })
await prisma.user.create({ data: user })

// Plain object — also works
await prisma.user.create({ data: { name: 'Alice' } })

// With hydrate: true → wraps the returned result too
const created = await prisma.user.create({ data: user, hydrate: true })
// created is a User ModelCore instance
```

### 5. Updates — always validated

```ts
// Every field passes through runValidate against the schema
await prisma.user.update({
  where: { id: 1 },
  data: { name: 'Bob' },
})
// throws if name fails type check, min, max, enum, etc.

// ModelCore instance also works
const update = new User({ name: 'Bob' })
await prisma.user.update({ where: { id: 1 }, data: update, hydrate: true })
// result is a User ModelCore instance
```

### 6. Validate without writing

```ts
const validated = prisma.user.validate({ name: 'Alice', email: 'alice@test.com' })
// Returns a User instance, or throws a ModelCoreError
```

---

## How it works

### Read path

```
No hydrate     ──> query() ──> plain Prisma result
hydrate: true  ──> query() ──> Model.createFrom(result)
                                └── coerce: true on relations → nested instances
```

### Update path

```
For each key in the update data:
  present in schema?
    ├── yes ──> runValidate(conf, value, key, false)  ← throws on invalid
    └── no  ──> skip

Then: query(args)
Then: hydrate? → wrap result if yes
```

### Create path

```
ModelCore instance or plain object → query(args) → result
No transformation needed — instances ARE the data.
```

### `hydrate: true` controls result wrapping only

| Operation | No flag | `hydrate: true` |
|---|---|---|
| `findUnique` | `T \| null` | wrapped `T \| null` |
| `findMany` | `T[]` | wrapped `T[]` |
| `create` | `T` | wrapped `T` |
| `update` | `T` | wrapped `T` |
| `upsert` | `T` | wrapped `T` |
| `delete` | `T` | wrapped `T` |
| `createMany` | `{ count }` | `{ count }` |
| `count`, aggregate | scalar | scalar |

---

## Generated code

### Model files (`src/models/generated/User.ts`)

```ts
import { Base, type SchemaDefinition } from '@bufferpunk/modelcore'
import { Post } from './Post'
import { RoleValues } from './Role'

export class User extends Base {
  private static _schema: SchemaDefinition | null = null;
  static override get schema(): SchemaDefinition {
    if (!User._schema) {
      User._schema = {
        id:    { type: Number, immutable: true, optional: true },
        name:  { type: String, min: 2, max: 80 },
        email: { type: String },
        role:  { type: String, enum: RoleValues, optional: true },
        posts: { type: Array, values: { type: Post, coerce: true }, optional: true },
        bio:   { type: String, optional: true },
        score: { type: Number, optional: true },
      } as const satisfies SchemaDefinition;
    }
    return User._schema;
  }
}
```

Key details:
- **Relation fields** (like `posts`) get `optional: true, coerce: true` — when Prisma returns them via `include`, ModelCore constructs Post instances from raw data recursively.
- **`@id` fields** → `immutable: true, optional: true`.
- **`@default(autoincrement())`** → `optional: true`.
- **DateTime** → `coerce: true` for string→Date.

**Type mappings:**

| Prisma type | ModelCore type |
|---|---|
| `String` | `String` |
| `Int` | `Number` |
| `Float` | `Number` |
| `Boolean` | `Boolean` |
| `DateTime` | `Date` |
| `BigInt` | `PrismaBigInt` (`bigint`, or a safe-integer number) |
| `Decimal` | `PrismaDecimal` (finite number, numeric string or `Prisma.Decimal`) |
| `Json` | generated from `prisma/field-schemas/Model.field.json` |
| `Bytes` | `PrismaBytes` (`Uint8Array`, including `Buffer`) |

Prisma returns `bigint`, `Decimal` objects and `Uint8Array` for these columns, which no built-in ModelCore type describes. `PrismaBigInt`, `PrismaDecimal` and `PrismaBytes` are small custom types shipped with this package (`prisma-modelcore/scalars`) and re-exported through the generated `PrismaScalars.ts` module, used as `{ type: PrismaBigInt, coerce: true, afterChecks: unwrapPrismaScalar }`. Each checks one value in constant time and stores the original value, not a wrapper.

`Json` has no fixed runtime type, so it is not described by a wrapper scalar. Each `Json` field requires an explicit JSON Schema file under `fieldSchemas`; the generator validates every file and translates it to ModelCore `FieldConfig` during `prisma generate`.

### Json field schemas (`prisma/field-schemas/Model.field.json`)

One file per `Json` (or `Json[]`) field, named `Model.field.json`. For `Json[]`, the file describes each array item.

```json
{
  "$schema": "../../node_modules/prisma-modelcore/schema/field-schemas.schema.json",
  "type": "object",
  "required": ["preferences"],
  "properties": {
    "preferences": {
      "type": "object",
      "required": ["theme", "maxRetries"],
      "properties": {
        "theme": { "type": "string", "enum": ["light", "dark"] },
        "maxRetries": { "type": "number", "minimum": 0, "maximum": 10 }
      }
    },
    "tags": {
      "type": "array",
      "items": { "type": "string", "minLength": 2 }
    }
  }
}
```

The generator turns that into ModelCore configuration on the generated model:

```ts
meta: {
  type: Object,
  keys: {
    "preferences": {
      type: Object,
      keys: {
        "theme": { type: String, enum: ["light", "dark"] },
        "maxRetries": { type: Number, min: 0, max: 10 },
      },
    },
    "tags": { type: Array, values: { type: String, min: 2 }, optional: true },
  },
  optional: true,
},
```

Supported JSON Schema subset:

| Keyword | ModelCore config | Notes |
|---|---|---|
| `type` | `String` / `Number` / `Boolean` / `Array` / `Object` | Required at every schema node; single type only |
| `properties` + `required` | `type: Object, keys: {...}` | `properties` is required for objects; keys not in `required` become `optional: true` |
| `items` | `type: Array, values: {...}` | `items` is required for arrays; tuple arrays are not supported |
| `enum` | `enum: [...]` | `string`, `number` and `boolean` only |
| `minimum` / `maximum` | `min` / `max` | Numbers only |
| `minLength` / `maxLength` | `min` / `max` | Strings only |
| `minItems` / `maxItems` | `min` / `max` | Arrays only |
| `$schema`, `title`, `description` | ignored metadata | `$schema` enables editor completion via the shipped meta-schema |

Unsupported keywords (`oneOf`, `anyOf`, `$ref`, `additionalProperties`, `pattern`, `integer`) and JSON `null` fail generation with a field-and-path error. ModelCore treats `null` and `undefined` as missing/none rather than as JSON values; JSON `null` support therefore follows ModelCore's future nullable semantics rather than inventing a wrapper here.

ModelCore object configs are closed shapes: only declared `properties` are constructed, so undeclared keys are dropped during validation/hydration. Missing, stale or invalid schema files fail `prisma generate` before generated files are cleaned or overwritten, for example:

```text
Json field "User.meta": no schema configured (expected User.meta.json in ...)
Json field "User.meta": unknown keyword "oneOf" at preferences
Field schema "Old.value.json" does not match a Json field in the Prisma schema
```

**Schema rules:**

| Prisma attribute | Schema config |
|---|---|
| `@id` | `immutable: true, optional: true` |
| `@default(autoincrement())` | `optional: true` |
| `@default(uuid())` / `@default(cuid())` | `optional: true` |
| `@updatedAt` | `default: () => new Date()` |
| `?` (optional field) | `optional: true` |
| Relation field (model type) | `optional: true, coerce: true` |
| `@default("value")` | `default: "value"` |
| `@default(now())` | `default: () => new Date()` |
| `@default(1)` on `BigInt` | `default: BigInt("1")` |
| `@default("0.00")` on `Decimal` | `default: "0.00"` (exact digits) |
| `@default("{}")` / `@default("[]")` on `Json` | `default: () => ({})` / `() => ([])` (fresh value per instance) |
| `@default(dbgenerated(...))` | none; the database applies it |

### Registry (`src/models/generated/index.ts`)

```ts
export { User } from './User'
export { Post } from './Post'

import { User as _User } from './User'
import { Post as _Post } from './Post'

export const registry = {
  User: _User,
  Post: _Post,
} as const

export type Registry = typeof registry
```

### Enums
For example `src/models/generated/Role.ts`
```ts
export enum Role {
  ADMIN = "ADMIN",
  USER = "USER",
}

export const RoleValues = ["ADMIN", "USER"] as const
```

---

## API reference

### `modelcoreExtension(registry)`

```ts
const prisma = new PrismaClient().$extends(modelcoreExtension(registry))
```

| Param | Type | Description |
|---|---|---|
| `registry` | `Record<string, typeof Base>` | Map of model name → ModelCore class (from generated `index.ts`) |

### `prisma.<model>.validate(data)`

Validate data against a model's schema — no database round-trip.

```ts
const user = prisma.user.validate({ name: 'Alice', email: 'alice@test.com' })
// User instance or throws ModelCoreError
```

### `hydrate: true`

Pass on any entity-returning query to wrap the result in ModelCore:

```ts
prisma.user.findMany({ hydrate: true })
prisma.user.findUnique({ where: { id: 1 }, hydrate: true })
prisma.user.create({ data: user, hydrate: true })
prisma.user.update({ where: { id: 1 }, data: update, hydrate: true })
prisma.user.upsert({ where: { id: 1 }, create, update, hydrate: true })
prisma.user.delete({ where: { id: 1 }, hydrate: true })
```

---

## Design rationale

### Why `coerce: true` on relation fields?

Generated schemas include relation fields with `coerce: true` and `optional: true`. When Prisma returns data with `include`, ModelCore's constructor calls `new RelatedModel(data)` for each item — recursively validating the entire tree. No separate wrapping step needed.

### Why field-level validation on updates?

ModelCore's `runValidate(conf, value, path, isNew)` validates a single field against its schema config. Updates pass each key through `runValidate` individually — partial data like `{ name: 'Bob' }` gets the same safety as full construction without requiring every field to be present.

---

## Limitations

- **`select` queries**: Partial results may omit required schema fields, causing `Model` instantiation to throw when hydrating. Use `include` for full wrapping, or make fields `optional` in your schema.
- **`_count` includes**: Passed through as-is (not a model).
- **Raw queries**: `$queryRaw` / `$executeRaw` have no model context — not intercepted.

---

## Compatibility & Resiliency Features

- **Prisma 7 Ready:** Fully supports standard JSON-RPC generator protocols.
- **Atomic Operations & Nested Relations:** Automatically identifies database-level actions (e.g. `{ increment: 1 }`, `{ connect: { id: 3 } }`) during validation loops and safely bypasses them to avoid runtime schema mismatches.
- **Hydration Boundary Resilience:** An runtime try/catch mechanism in result wrapping guards read pipelines. If a database record does not align with your schema class config, it prints a console warning and falls back to returning the raw database payload directly instead of crashing.

For more details on generator protocols, circular relationship resolution, and runtime interception flow, see [Architecture and Design](docs/architecture.md).

---

## License
MIT © [bufferpunk](https://bufferpunk.com)

