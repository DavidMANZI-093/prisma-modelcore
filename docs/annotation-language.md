# Annotation language for `Json` fields

This document specifies the `@mc` annotation language: its syntax, its
meaning, and the ModelCore configuration it compiles to. An annotation
states the shape of the JSON value stored in a Prisma `Json` field. The
annotation belongs to the field, lives in the field's doc comment, and has
no runtime of its own; it compiles away at `prisma generate`.

```prisma
model User {
  /// @mc
  /// keys:
  ///   tags?: string[]
  ///   preferences:
  ///     theme: string("light", "dark")
  ///     maxRetries: number(0..10)
  meta Json?
}
```

## 1. Placement

- The annotation is the run of `///` doc-comment lines immediately above a
  `Json` / `Json[]` field, starting at a line whose stripped content is
  exactly `@mc` or `@modelcore` (`@mc` is canonical; `@modelcore` is an
  alias).
- `///` lines before `@mc` are ignored. The parser strips `///` plus one
  optional space from each annotation line.
- Blank `///` lines inside the annotation are ignored. The first
  non-`///` line ends the annotation.
- Annotations are read from the schema file at `schemaPath` and matched
  to fields by model and field name.
- Every `Json` / `Json[]` field MUST have exactly one annotation. An
  annotation on a non-`Json` field is an error.
- For a `Json[]` field, the annotation describes each item of the array.

## 2. Grammar

The grammar below is written in [Extended Backus–Naur form (EBNF)](https://en.wikipedia.org/wiki/Extended_Backus%E2%80%93Naur_form).

```ebnf
annotation    = directive, { define-block }, [ root-form ] ;
directive     = "@mc" | "@modelcore" ;
define-block  = "@mc.define", name, NEWLINE, closed-root-form ;
root-form     = object-root | array-root | type ;
object-root   = "keys", ":", ( "{", "}" | INDENT, object-entry,
                               { object-entry }, DEDENT ) ;
array-root    = "values", ":", type ;
object-entry  = key, [ "?" ], ":", [ type
                                  | INDENT, object-entry,
                                    { object-entry }, DEDENT ] ;
key           = identifier | json-string ;
type          = ( scalar, [ constraint ] | named-type ), { "[]" } ;
closed-root-form
              = closed-object-root | closed-array-root | closed-type ;
closed-object-root
              = "keys", ":", ( "{", "}" | INDENT, closed-entry,
                               { closed-entry }, DEDENT ) ;
closed-array-root
              = "values", ":", closed-type ;
closed-entry  = key, [ "?" ], ":", [ closed-type
                                  | INDENT, closed-entry,
                                    { closed-entry }, DEDENT ] ;
closed-type   = scalar, [ constraint ], { "[]" } ;
scalar        = "string" | "number" | "boolean" ;
named-type    = name ;
constraint    = "(", ( range | enum-list ), ")" ;
range         = [ number ], "..", [ number ] ;
enum-list     = literal, { ",", literal } ;
literal       = json-string | number ;
name          = letter, { letter | digit | "_" } ;
identifier    = ( "_" | letter ), { letter | digit | "_" } ;
```

Layout rules:

- `INDENT` / `DEDENT` are synthesized from leading spaces (Python-style).
  Indentation uses spaces only; a tab in indentation is an error. A dedent
  MUST return to an indentation level already on the stack.
- One object entry per line. Entry-level commas are errors. Commas appear
  only inside `(...)` enum lists.
- Whitespace is allowed around `..`, around commas inside `(...)`, and
  after `:`.
- There are no comments inside an annotation.
- A definition `name` starts with an ASCII letter. Its first character
  determines scope: uppercase (`A`–`Z`) is schema-global; lowercase
  (`a`–`z`) is local to the annotation ([&sect;7](#7-named-definitions)). Scalar names are reserved
  and cannot be used as definition names.
- Number tokens are JSON-style finite numbers (optional `-`, digits,
  optional fraction/exponent): no `NaN`, no `Infinity`, no trailing
  decimal point (`1.` is an error). A `.` starts a fraction only when a
  digit follows and it is not the `..` operator, so `1..5` is unambiguous.
- String literals and quoted keys are JSON double-quoted strings with
  standard JSON escapes.

## 3. Roots

Exactly one root form applies to a field:

| Root form                            | Meaning                | Compiles to                      |
| ------------------------------------ | ---------------------- | -------------------------------- |
| `keys:` block, or `keys: {}`         | the value is an object | `{ type: Object, keys: {...} }`  |
| `values: <type>`                     | the value is an array  | `{ type: Array, values: {...} }` |
| bare `<type>` (e.g. `number(0..10)`) | the value is that type | the type's config                |

`keys:` appears only at the root. It distinguishes an object root from an
array root; nested objects are inferred from indentation ([&sect;4](#4-object-entries)).

## 4. Object entries

```
keys:
  tags?: string[]
  preferences:
    theme: string("light", "dark")
    maxRetries: number(0..10)
  "quoted-key": boolean
```

- `name?:` marks an optional entry. Without `?` the entry is required.
- Unquoted keys are identifiers (`[A-Za-z_][A-Za-z0-9_]*`). Any other key
  is a JSON double-quoted string. Duplicate keys, including duplicates
  that appear only after unquoting, are errors.
- An entry with an indented block beneath it is a nested object. No
  `keys:` repeat and no `object` keyword is used at nested levels.
- An empty object at the root is `keys: {}`.

## 5. Types

| Annotation       | Compiles to                                                      |
| ---------------- | ---------------------------------------------------------------- |
| `string`         | `{ type: String }`                                               |
| `number`         | `{ type: Number }` &mdash; finite values only                    |
| `boolean`        | `{ type: Boolean }`                                              |
| `T[]`            | `{ type: Array, values: T }` &mdash; postfix; `string[][]` nests |
| `Name`, `Name[]` | the defined shape ([&sect;7](#7-named-definitions))              |

A constraint binds to its scalar before any `[]` suffix: `number(0..10)[]`
is an array of bounded numbers.

## 6. Constraints

A constraint in `(...)` is either a range (contains `..`) or an enum list
(comma-separated literals). Mixing the two in one constraint is an error.
There is no `|` separator.

### 6.1 Ranges

Ranges are inclusive at both endpoints.

| Annotation      | Compiles to                         | Meaning        |
| --------------- | ----------------------------------- | -------------- |
| `number(0..10)` | `{ type: Number, min: 0, max: 10 }` | 0 ≤ value ≤ 10 |
| `number(0..)`   | `{ type: Number, min: 0 }`          | value ≥ 0      |
| `number(..10)`  | `{ type: Number, max: 10 }`         | value ≤ 10     |
| `number(5..5)`  | `{ type: Number, min: 5, max: 5 }`  | exactly 5      |
| `string(1..80)` | `{ type: String, min: 1, max: 80 }` | length 1–80    |
| `string(1..)`   | `{ type: String, min: 1 }`          | length ≥ 1     |
| `string(..80)`  | `{ type: String, max: 80 }`         | length ≤ 80    |

- `min > max` is an error. `(..)` with no endpoint is an error.
- Number bounds may be negative, zero, or decimal.
- For `string`, a numeric range constrains length: bounds are
  non-negative integers, counted as ModelCore counts them
  (`String.length`, UTF-16 code units). Negative or fractional length
  bounds are errors.

### 6.2 Enum lists

| Annotation                | Compiles to                                 |
| ------------------------- | ------------------------------------------- |
| `string("light", "dark")` | `{ type: String, enum: ["light", "dark"] }` |
| `string("only")`          | `{ type: String, enum: ["only"] }`          |
| `number(1, 2, 3)`         | `{ type: Number, enum: [1, 2, 3] }`         |

- The list is non-empty; duplicate literals are errors. A single literal
  is allowed.
- Literals must match the base type: JSON strings for `string`, numbers
  for `number`. A numeric enum on `string` is an error.

### 6.3 Applicability

| Base                         | Range        | Enum list        |
| ---------------------------- | ------------ | ---------------- |
| `number`                     | value range  | numeric literals |
| `string`                     | length range | string literals  |
| `boolean`                    | error        | error            |
| arrays, objects, named types | error        | error            |

## 7. Named definitions

A definition belongs to the annotation of the field that declares it;
there is no standalone declaration site. The owning field uses the
definition as its root unless a further root form selects a different
root. A global definition can then be featured in any other `Json`
annotation in the schema:

```prisma
model User {
  /// @mc
  /// @mc.define Address
  /// keys:
  ///   city: string
  ///   country: string
  shipping Json

  /// @mc
  /// keys:
  ///   billing: Address
  ///   shipping: Address
  ///   previous: Address[]
  profile Json
}
```

- `@mc.define <name>` names the shape given by the one root form that
  immediately follows it. A named type is written as the bare name in
  type position: as a whole root, as an object entry's type, or as an
  array's item type (`Address`, `Address[]`, `values: Address[]`).
- Scope is determined by the first character of `<name>`:
  - Uppercase (`A`–`Z`): **schema-global**. The name is available to
    every `Json` annotation in the schema.
  - Lowercase (`a`–`z`): **local** to the annotation that defines it.
- A definition body is closed. It may contain scalars with constraints,
  arrays of them, and nested inline objects whose entries are likewise
  closed; it MUST NOT contain named types. Named types compose only at
  field level (in a root form or an inline object outside any
  definition), so recursive and cyclic definitions cannot be written.
- After one or more define-blocks, a further root form is the field's
  root selector. With exactly one define-block and no selector, the
  defined root is the field root. With several define-blocks and no
  selector, the field root is ambiguous and that is an error.
- Global definitions are collected from every annotation in the schema
  before references are resolved, so a global may be featured before its
  owning field appears. A local definition must be defined before use
  within its own annotation.
- Duplicate names are errors: a global name defined more than once
  anywhere in the schema, or a local name defined more than once in one
  annotation. A local and a global name are distinct names (`root` and
  `Root` do not collide).
- An undefined named type is an error. When no definition matches
  exactly, the error states that case determines scope (see above) so a
  wrong-case name is not reported as merely undefined.
- Constraints do not apply to named types: `Address(1..2)` is an error.
- Unused definitions are allowed, local and global alike.

## 8. Runtime semantics

- The annotation describes the JSON value inside the column. Prisma
  attributes (`@default`, `@unique`, `Json?`) govern the column itself;
  the annotation never changes column optionality.
- Missing and `null` are the same thing. A required entry that is missing
  or `null` fails validation; an optional entry that is missing or `null`
  is absent. There is no spelling for a distinct JSON `null` value.
- Object entries not declared in `keys:` are dropped. The annotation
  declares the keys a model keeps; it does not reject undeclared keys.
- `number` accepts fractional values. There is no integer-only type.

## 9. Limits

The language provides no spelling for: an unconstrained/wildcard value,
shape unions, tuples, pattern constraints, free-form string-keyed maps,
named types inside a definition (including recursive shapes), defaults
inside the JSON, array length bounds, or boolean constraints.

## 10. Errors

All annotation parsing and validation happens during `prisma generate`,
before the output folder is cleaned or written; a bad annotation leaves
previously generated output untouched, and generation exits non-zero.

Errors name the field and the offending annotation line, for example:
`Json field "User.meta": ... at preferences.theme (annotation line 4)`.

Errors include: a missing annotation; an annotation on a non-`Json`
field; multiple annotations on one field; unknown keywords or types;
duplicate keys or definition names; an undefined named type; a named
type inside a definition; a local named type used before its definition;
mixed root forms; tabs in indentation; misaligned dedents; entry-level
commas; an empty range `(..)`; `min > max`; duplicate enum literals; a
constraint mixing a range with an enum list; a constraint on `boolean`,
an array, an object, or a named type; a numeric enum on `string`;
negative or fractional string length bounds; `NaN`, `Infinity`, or
trailing-dot number literals.
