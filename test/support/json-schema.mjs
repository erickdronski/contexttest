// A small JSON Schema (draft 2020-12) validator for the repository's own
// schemas, so tests can check documents against them without a dependency.
// It implements exactly the keywords those schemas use and throws on any
// other keyword, so a schema can never rely on a rule this validator would
// silently skip.
//
// validate(schema, value, { closed }) returns a list of error strings. With
// `closed`, a schema that declares `type: "object"` and `properties` but
// leaves `additionalProperties` unset rejects undeclared keys too (partial
// views inside if, then, and oneOf branches declare no type). The published
// report schema stays open (fields can be added within a schema version);
// tests use `closed` to require that every field the code writes is declared.

const ANNOTATIONS = new Set(['$schema', '$id', '$defs', '$comment', 'title', 'description', 'default', 'examples', 'deprecated']);
const KEYWORDS = new Set([
  '$ref', 'type', 'enum', 'const', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'minLength', 'maxLength', 'pattern',
  'items', 'prefixItems', 'minItems', 'maxItems', 'properties', 'additionalProperties', 'required', 'propertyNames',
  'allOf', 'anyOf', 'oneOf', 'not', 'if', 'then', 'else',
]);
// Keywords whose subschemas apply to the same value, as opposed to a child.
const IN_PLACE = new Set(['allOf', 'anyOf', 'oneOf', 'not', 'if', 'then', 'else']);
const declaresObject = (node) => node.type === 'object' || (Array.isArray(node.type) && node.type.includes('object'));

const typeOf = (value) => (value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value);
const matchesType = (value, type) => (type === 'integer' ? Number.isInteger(value) : type === 'number' ? typeof value === 'number' && Number.isFinite(value) : typeOf(value) === type);
const equal = (left, right) => JSON.stringify(left) === JSON.stringify(right);

function resolve(root, ref) {
  if (!ref.startsWith('#/')) throw new Error(`Only local $ref values are supported, not ${ref}`);
  return ref.slice(2).split('/').reduce((node, part) => {
    const key = part.replaceAll('~1', '/').replaceAll('~0', '~');
    if (!node || !(key in node)) throw new Error(`Unresolvable $ref ${ref}`);
    return node[key];
  }, root);
}

export function validate(schema, value, { root = schema, closed = false } = {}) {
  const errors = [];
  check(schema, value, '$');
  return errors;

  function check(node, data, where) {
    if (node === true) return true;
    if (node === false) { errors.push(`${where} is not allowed`); return false; }
    for (const keyword of Object.keys(node)) {
      if (!KEYWORDS.has(keyword) && !ANNOTATIONS.has(keyword)) throw new Error(`Unsupported JSON Schema keyword "${keyword}" at ${where}`);
    }
    const before = errors.length;
    const fail = (message) => errors.push(`${where} ${message}`);
    // Run a subschema without keeping its errors; return whether it passed.
    const passes = (subschema) => {
      const mark = errors.length;
      check(subschema, data, where);
      const ok = errors.length === mark;
      errors.length = mark;
      return ok;
    };
    if (node.$ref) check(resolve(root, node.$ref), data, where);
    if (node.type !== undefined) {
      const types = Array.isArray(node.type) ? node.type : [node.type];
      if (!types.some((type) => matchesType(data, type))) fail(`must be ${types.join(' or ')}, not ${typeOf(data)}`);
    }
    if (node.enum && !node.enum.some((item) => equal(item, data))) fail(`must be one of ${node.enum.map((item) => JSON.stringify(item)).join(', ')}`);
    if ('const' in node && !equal(node.const, data)) fail(`must be ${JSON.stringify(node.const)}`);
    if (typeof data === 'number') {
      if (node.minimum !== undefined && data < node.minimum) fail(`must be at least ${node.minimum}`);
      if (node.maximum !== undefined && data > node.maximum) fail(`must be at most ${node.maximum}`);
      if (node.exclusiveMinimum !== undefined && data <= node.exclusiveMinimum) fail(`must be greater than ${node.exclusiveMinimum}`);
      if (node.exclusiveMaximum !== undefined && data >= node.exclusiveMaximum) fail(`must be less than ${node.exclusiveMaximum}`);
    }
    if (typeof data === 'string') {
      const length = [...data].length;
      if (node.minLength !== undefined && length < node.minLength) fail(`must have at least ${node.minLength} character(s)`);
      if (node.maxLength !== undefined && length > node.maxLength) fail(`must have at most ${node.maxLength} character(s)`);
      if (node.pattern !== undefined && !new RegExp(node.pattern, 'u').test(data)) fail(`must match ${node.pattern}`);
    }
    if (Array.isArray(data)) {
      if (node.minItems !== undefined && data.length < node.minItems) fail(`must have at least ${node.minItems} item(s)`);
      if (node.maxItems !== undefined && data.length > node.maxItems) fail(`must have at most ${node.maxItems} item(s)`);
      const prefix = node.prefixItems ?? [];
      data.forEach((item, index) => {
        if (index < prefix.length) check(prefix[index], item, `${where}[${index}]`);
        else if (node.items !== undefined) check(node.items, item, `${where}[${index}]`);
      });
    }
    if (typeOf(data) === 'object') {
      for (const key of node.required ?? []) if (!(key in data)) fail(`must have property "${key}"`);
      const declared = node.properties ?? {};
      for (const [key, item] of Object.entries(data)) {
        if (key in declared) check(declared[key], item, `${where}.${key}`);
        else if (node.additionalProperties !== undefined) check(node.additionalProperties, item, `${where}.${key}`);
        else if (closed && node.properties && declaresObject(node)) fail(`has undeclared property "${key}"`);
        if (node.propertyNames !== undefined) check(node.propertyNames, key, `${where} property name "${key}"`);
      }
    }
    for (const subschema of node.allOf ?? []) check(subschema, data, where);
    if (node.anyOf && !node.anyOf.some((subschema) => passes(subschema))) fail(`must match at least one of ${node.anyOf.length} alternatives`);
    if (node.oneOf) {
      const matched = node.oneOf.filter((subschema) => passes(subschema)).length;
      if (matched !== 1) fail(`must match exactly one of ${node.oneOf.length} alternatives (matched ${matched})`);
    }
    if (node.not !== undefined && passes(node.not)) fail('must not match the excluded schema');
    if (node.if !== undefined) {
      if (passes(node.if)) { if (node.then !== undefined) check(node.then, data, where); }
      else if (node.else !== undefined) check(node.else, data, where);
    }
    return errors.length === before;
  }
}

// Rules strict validators (Ajv with `strict: true`) enforce that this
// validator would not notice on its own: every `required` key is declared in
// the same subschema's `properties`, `type` is never a list (union types),
// and `prefixItems` is never used (an open tuple fails strictTuples).
export function strictProblems(schema, where = '$') {
  if (typeof schema !== 'object' || schema === null) return [];
  const problems = [];
  if (Array.isArray(schema.type)) problems.push(`${where}: union type ${JSON.stringify(schema.type)}`);
  if (schema.prefixItems) problems.push(`${where}: prefixItems`);
  for (const key of schema.required ?? []) if (!schema.properties || !(key in schema.properties)) problems.push(`${where}: required "${key}" is not declared in properties`);
  for (const [keyword, value] of Object.entries(schema)) {
    if (['properties', '$defs'].includes(keyword)) for (const [name, child] of Object.entries(value)) problems.push(...strictProblems(child, `${where}.${keyword}.${name}`));
    else if (Array.isArray(value) && (IN_PLACE.has(keyword) || keyword === 'prefixItems')) value.forEach((child, index) => problems.push(...strictProblems(child, `${where}.${keyword}[${index}]`)));
    else if (['items', 'additionalProperties', 'propertyNames', 'not', 'if', 'then', 'else'].includes(keyword)) problems.push(...strictProblems(value, `${where}.${keyword}`));
  }
  return problems;
}
