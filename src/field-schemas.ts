import fs from 'node:fs';
import path from 'node:path';

export interface JsonFieldLocation {
  model: string;
  field: string;
}

const TYPES = new Set(['object', 'array', 'string', 'number', 'boolean']);

const KEYWORDS = new Set([
  '$schema', 'title', 'description', 'type', 'properties', 'required',
  'items', 'enum', 'minimum', 'maximum', 'minLength', 'maxLength',
  'minItems', 'maxItems',
]);

const TYPE_KEYWORDS: Record<string, Set<string>> = {
  string: new Set(['$schema', 'title', 'description', 'type', 'enum', 'minLength', 'maxLength']),
  number: new Set(['$schema', 'title', 'description', 'type', 'enum', 'minimum', 'maximum']),
  boolean: new Set(['$schema', 'title', 'description', 'type', 'enum']),
  array: new Set(['$schema', 'title', 'description', 'type', 'items', 'minItems', 'maxItems']),
  object: new Set(['$schema', 'title', 'description', 'type', 'properties', 'required']),
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function pathSuffix(pathParts: string[]): string {
  return pathParts.length > 0 ? ` at ${pathParts.join('.')}` : '';
}

function fail(fieldKey: string, pathParts: string[], message: string): never {
  throw new Error(`Json field "${fieldKey}": ${message}${pathSuffix(pathParts)}`);
}

function checkMetadata(value: unknown, fieldKey: string, pathParts: string[], keyword: string): void {
  if (typeof value !== 'string') fail(fieldKey, pathParts, `"${keyword}" must be a string`);
}

function checkBound(value: unknown, fieldKey: string, pathParts: string[], keyword: string, kind: 'number' | 'length'): number {
  if (kind === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) fail(fieldKey, pathParts, `"${keyword}" must be a finite number`);
    return value;
  }

  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    fail(fieldKey, pathParts, `"${keyword}" must be a non-negative integer`);
  }
  return value;
}

function compileEnum(value: unknown, type: string, fieldKey: string, pathParts: string[]): string {
  if (!Array.isArray(value) || value.length === 0) fail(fieldKey, pathParts, '"enum" must be a non-empty array');
  if (type !== 'string' && type !== 'number' && type !== 'boolean') {
    fail(fieldKey, pathParts, '"enum" is only supported for string, number and boolean');
  }

  const seen = new Set<string>();
  for (const item of value) {
    if (item === null) fail(fieldKey, pathParts, 'JSON null is not supported by ModelCore (null and undefined mean missing)');
    if (
      (type === 'string' && typeof item !== 'string') ||
      (type === 'number' && (typeof item !== 'number' || !Number.isFinite(item))) ||
      (type === 'boolean' && typeof item !== 'boolean')
    ) {
      fail(fieldKey, pathParts, `"enum" values must match type "${type}"`);
    }
    const marker = `${typeof item}:${String(item)}`;
    if (seen.has(marker)) fail(fieldKey, pathParts, '"enum" values must be unique');
    seen.add(marker);
  }

  return `enum: ${JSON.stringify(value)}`;
}

function compileSchema(schema: unknown, fieldKey: string, pathParts: string[]): string {
  if (!isPlainObject(schema)) fail(fieldKey, pathParts, 'schema must be a JSON object');

  for (const keyword of Object.keys(schema)) {
    if (!KEYWORDS.has(keyword)) fail(fieldKey, pathParts, `unknown keyword "${keyword}"`);
  }

  if ('$schema' in schema) checkMetadata(schema.$schema, fieldKey, pathParts, '$schema');
  if ('title' in schema) checkMetadata(schema.title, fieldKey, pathParts, 'title');
  if ('description' in schema) checkMetadata(schema.description, fieldKey, pathParts, 'description');

  if (!('type' in schema)) fail(fieldKey, pathParts, 'missing "type"');

  const rawType = schema.type;
  if (Array.isArray(rawType)) {
    if (rawType.includes('null')) fail(fieldKey, pathParts, 'JSON null is not supported by ModelCore (null and undefined mean missing)');
    fail(fieldKey, pathParts, '"type" must be a single string (unions are not supported)');
  }
  if (typeof rawType !== 'string') fail(fieldKey, pathParts, '"type" must be a string');
  if (rawType === 'null') fail(fieldKey, pathParts, 'JSON null is not supported by ModelCore (null and undefined mean missing)');
  if (rawType === 'integer') fail(fieldKey, pathParts, 'unsupported type "integer" (use "number")');
  if (!TYPES.has(rawType)) fail(fieldKey, pathParts, `unknown type "${rawType}"`);

  const allowed = TYPE_KEYWORDS[rawType];
  for (const keyword of Object.keys(schema)) {
    if (!allowed.has(keyword)) fail(fieldKey, pathParts, `keyword "${keyword}" is not valid for type "${rawType}"`);
  }

  switch (rawType) {
    case 'string': {
      const parts = ['type: String'];
      let min: number | undefined;
      let max: number | undefined;
      if ('minLength' in schema) {
        min = checkBound(schema.minLength, fieldKey, pathParts, 'minLength', 'length');
        parts.push(`min: ${JSON.stringify(min)}`);
      }
      if ('maxLength' in schema) {
        max = checkBound(schema.maxLength, fieldKey, pathParts, 'maxLength', 'length');
        parts.push(`max: ${JSON.stringify(max)}`);
      }
      if (min !== undefined && max !== undefined && min > max) fail(fieldKey, pathParts, '"minLength" cannot exceed "maxLength"');
      if ('enum' in schema) parts.push(compileEnum(schema.enum, rawType, fieldKey, pathParts));
      return parts.join(', ');
    }

    case 'number': {
      const parts = ['type: Number'];
      let min: number | undefined;
      let max: number | undefined;
      if ('minimum' in schema) {
        min = checkBound(schema.minimum, fieldKey, pathParts, 'minimum', 'number');
        parts.push(`min: ${JSON.stringify(min)}`);
      }
      if ('maximum' in schema) {
        max = checkBound(schema.maximum, fieldKey, pathParts, 'maximum', 'number');
        parts.push(`max: ${JSON.stringify(max)}`);
      }
      if (min !== undefined && max !== undefined && min > max) fail(fieldKey, pathParts, '"minimum" cannot exceed "maximum"');
      if ('enum' in schema) parts.push(compileEnum(schema.enum, rawType, fieldKey, pathParts));
      return parts.join(', ');
    }

    case 'boolean': {
      const parts = ['type: Boolean'];
      if ('enum' in schema) parts.push(compileEnum(schema.enum, rawType, fieldKey, pathParts));
      return parts.join(', ');
    }

    case 'array': {
      const parts = ['type: Array'];
      let min: number | undefined;
      let max: number | undefined;
      if ('minItems' in schema) {
        min = checkBound(schema.minItems, fieldKey, pathParts, 'minItems', 'length');
        parts.push(`min: ${JSON.stringify(min)}`);
      }
      if ('maxItems' in schema) {
        max = checkBound(schema.maxItems, fieldKey, pathParts, 'maxItems', 'length');
        parts.push(`max: ${JSON.stringify(max)}`);
      }
      if (min !== undefined && max !== undefined && min > max) fail(fieldKey, pathParts, '"minItems" cannot exceed "maxItems"');
      if (!('items' in schema)) fail(fieldKey, pathParts, '"items" is required for type "array"');
      if (!isPlainObject(schema.items)) {
        fail(fieldKey, pathParts.concat('items'), 'tuple items are not supported; "items" must be a schema object');
      }
      const values = compileSchema(schema.items, fieldKey, pathParts.concat('items'));
      parts.push(`values: { ${values} }`);
      return parts.join(', ');
    }

    case 'object': {
      if (!('properties' in schema)) {
        fail(fieldKey, pathParts, '"properties" is required for type "object" (use {} for an empty object)');
      }
      if (!isPlainObject(schema.properties)) fail(fieldKey, pathParts, '"properties" must be an object');

      const required = new Set<string>();
      if ('required' in schema) {
        if (!Array.isArray(schema.required) || schema.required.some((key) => typeof key !== 'string')) {
          fail(fieldKey, pathParts, '"required" must be an array of strings');
        }
        for (const key of schema.required as string[]) {
          if (required.has(key)) fail(fieldKey, pathParts, `"required" contains duplicate "${key}"`);
          if (!Object.prototype.hasOwnProperty.call(schema.properties, key)) {
            fail(fieldKey, pathParts, `required key "${key}" is not listed in "properties"`);
          }
          required.add(key);
        }
      }

      const entries: string[] = [];
      for (const key of Object.keys(schema.properties)) {
        const propertySchema = (schema.properties as Record<string, unknown>)[key];
        const compiled = compileSchema(propertySchema, fieldKey, pathParts.concat(key));
        const optional = required.has(key) ? '' : ', optional: true';
        entries.push(`${JSON.stringify(key)}: { ${compiled}${optional} }`);
      }
      const keys = entries.length > 0 ? `{ ${entries.join(', ')} }` : '{}';
      return `type: Object, keys: ${keys}`;
    }
  }

  return '';
}

export function translateFieldSchema(schema: unknown, fieldKey: string): string {
  return compileSchema(schema, fieldKey, []);
}

/**
 * Load `Model.field.json` files for every Json field in the Prisma schema.
 * Returns a nested map: model name -> field name -> ModelCore config fragment.
 */
export function loadFieldSchemas(directory: string, jsonFields: JsonFieldLocation[]): Map<string, Map<string, string>> {
  if (!fs.existsSync(directory)) throw new Error(`Field schemas directory not found: ${directory}`);
  if (!fs.statSync(directory).isDirectory()) throw new Error(`Field schemas path must be a directory: ${directory}`);

  const expected = new Set(jsonFields.map(({ model, field }) => `${model}.${field}`));
  const seen = new Set<string>();
  const result = new Map<string, Map<string, string>>();

  const files = fs.readdirSync(directory).filter((file) => file.endsWith('.json')).sort();

  for (const file of files) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)\.json$/.exec(file);
    if (!match) throw new Error(`Field schema file "${file}": expected "Model.field.json"`);

    const modelName = match[1];
    const fieldName = match[2];
    const fieldKey = `${modelName}.${fieldName}`;

    if (!expected.has(fieldKey)) {
      throw new Error(`Field schema "${file}" does not match a Json field in the Prisma schema`);
    }
    seen.add(fieldKey);

    const filePath = path.join(directory, file);
    let raw: string;
    try {
      raw = fs.readFileSync(filePath, 'utf-8');
    } catch (e) {
      throw new Error(`Json field "${fieldKey}": failed to read ${file}: ${e instanceof Error ? e.message : String(e)}`);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      throw new Error(`Json field "${fieldKey}": invalid JSON in ${file}: ${e instanceof Error ? e.message : String(e)}`);
    }

    let modelSchemas = result.get(modelName);
    if (!modelSchemas) {
      modelSchemas = new Map<string, string>();
      result.set(modelName, modelSchemas);
    }
    modelSchemas.set(fieldName, translateFieldSchema(parsed, fieldKey));
  }

  for (const fieldKey of expected) {
    if (!seen.has(fieldKey)) {
      throw new Error(`Json field "${fieldKey}": no schema configured (expected ${fieldKey}.json in ${directory})`);
    }
  }

  return result;
}
