import { deepStrictEqual, rejects, strictEqual } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import { procedure, type VovkJSONSchemaBase } from 'vovk';
import { z } from 'zod';
import { validateOnClient } from '../index.js';

const fullSchema = { $schema: '', segments: {} };
const $schema = 'https://json-schema.org/draft/2020-12/schema' as const;

const validateBody = (body: unknown, schema: object) =>
  validateOnClient({ body }, { body: schema as VovkJSONSchemaBase }, { fullSchema, endpoint: '/x' });

describe('vovk-ajv', () => {
  it('Validates a schema with keywords JSON Schema does not define', async () => {
    const schema = {
      $schema,
      type: 'object',
      properties: {
        // Zod's .meta({ example })
        name: { type: 'string', maxLength: 5, example: 'Alice', description: 'User name' },
        // OpenAPI keywords a mixin carries
        pet: {
          oneOf: [{ type: 'object', properties: { kind: { const: 'cat' } } }],
          discriminator: { propertyName: 'kind' },
          xml: { name: 'pet' },
          externalDocs: { url: 'https://example.com' },
          'x-go-name': 'Pet',
        },
      },
      required: ['name'],
    };

    await validateBody({ name: 'Bob', pet: { kind: 'cat' } }, schema);
    await rejects(validateBody({ name: 'Robert' }, schema), /data\/name must NOT have more than 5 characters/);
  });

  it('Validates a schema that refers to itself, as a tree used as the whole body', async (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    const Category = z.object({
      name: z.string(),
      get children() {
        return z.array(Category);
      },
    });
    const schema = z.toJSONSchema(Category);
    strictEqual(JSON.stringify(schema).includes('"$ref":"#"'), true);

    await validateBody({ name: 'a', children: [{ name: 'b', children: [] }] }, schema);
    await rejects(
      validateBody({ name: 'a', children: [{ name: 1, children: [] }] }, schema),
      /children\/0\/name must be string/
    );
    strictEqual(warn.mock.callCount(), 0);
  });

  it('Skips client-side validation for a schema Ajv cannot compile', async (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    const schema = { $schema, type: 'object', properties: { a: { $ref: '#/$defs/Missing' } } };

    await validateBody({ a: 1 }, schema);
    await validateBody({ a: 2 }, schema);

    strictEqual(warn.mock.callCount(), 1);
  });

  it('Reads a pattern the way JavaScript does', async () => {
    // escapes Zod's regexes keep, which the u flag refuses
    const cases = [
      ['^\\d{3}\\-\\d{4}$', '555-1234', '5551234'],
      ['^[\\w-.]+$', 'a.b-c', 'a b'],
      ['^[a-z\\_]+$', 'a_b', 'A'],
      ['^\\#[0-9a-f]{6}$', '#ff00aa', 'ff00aa'],
    ];
    for (const [pattern, valid, invalid] of cases) {
      const schema = { $schema, type: 'object', properties: { v: { type: 'string', pattern } }, required: ['v'] };
      await validateBody({ v: valid }, schema);
      await rejects(validateBody({ v: invalid }, schema), /data\/v must match pattern/);
    }
  });

  it('Reads a Unicode property escape, next to the escapes the u flag refuses', async () => {
    // z.emoji() and z.string().regex(/^\p{L}+$/u) emit \p{…}, which JavaScript reads only with the u flag
    const cases = {
      emoji: ['^(\\p{Extended_Pictographic}|\\p{Emoji_Component})+$', '😀', 'a'],
      letters: ['^\\p{L}+$', 'Zoë', 'Zo1'],
      // the escapes of the test above, in the same schema
      phone: ['^\\d{3}\\-\\d{4}$', '555-1234', '5551234'],
      slug: ['^[\\w-.]+$', 'a.b-c', 'a b'],
    };
    const entries = Object.entries(cases);
    const schema = {
      $schema,
      type: 'object',
      properties: Object.fromEntries(entries.map(([key, [pattern]]) => [key, { type: 'string', pattern }])),
    };

    await validateBody(Object.fromEntries(entries.map(([key, [, valid]]) => [key, valid])), schema);
    for (const [key, [, , invalid]] of entries) {
      await rejects(validateBody({ [key]: invalid }, schema), new RegExp(`data/${key} must match pattern`));
    }
  });

  it('Reads the boolean exclusive bounds of OpenAPI 3.0', async () => {
    const schema = {
      type: 'object',
      properties: {
        age: { type: 'integer', minimum: 0, exclusiveMinimum: true },
        price: { type: 'number', maximum: 10, exclusiveMaximum: false },
        name: { type: 'string', nullable: true },
      },
    };

    await validateBody({ age: 1, price: 10, name: null }, schema);
    await rejects(validateBody({ age: 0 }, schema), /data\/age must be > 0/);
    await rejects(validateBody({ price: 11 }, schema), /data\/price must be <= 10/);
    // the schema the client holds stays as it is
    strictEqual(schema.properties.age.exclusiveMinimum, true);
  });

  it('Validates a FormData body with the types its strings stand for', async () => {
    const schema = {
      $schema,
      type: 'object',
      properties: { age: { type: 'number' }, tags: { type: 'array', items: { type: 'string' } } },
      required: ['age'],
      'x-contentType': ['multipart/form-data'],
    };
    const form = new FormData();
    form.append('age', '5');
    form.append('tags', 'a');
    form.append('tags', 'b');
    const invalid = new FormData();
    invalid.append('age', 'five');

    await validateBody(form, schema);
    deepStrictEqual(form.getAll('age'), ['5']);
    await rejects(validateBody(invalid, schema), /data\/age must be number/);
    await rejects(validateBody({ age: '5' }, schema), /data\/age must be number/);
  });

  it('Validates params and query as the strings a URL carries', async () => {
    // the input schema of z.coerce.number() is a number, the server coerces the string it gets
    const getItems = procedure({
      params: z.object({ id: z.coerce.number() }),
      query: z.object({ page: z.coerce.number().default(1) }),
    }).handle(async () => null);
    const validate = (input: { params?: object; query?: object }) =>
      validateOnClient(input, getItems.schema.validation ?? {}, { fullSchema, endpoint: '/x' });

    await validate({ params: { id: '1' } });
    await validate({ query: { page: '2' } });
    await rejects(validate({ params: { id: 'one' } }), /Invalid params: data\/id must be number/);
    await rejects(validate({ query: { page: 'two' } }), /Invalid query: data\/page must be number/);
  });

  it('Leaves the query and params as the caller gave them, a coercible string included', async () => {
    const getItems = procedure({
      params: z.object({ id: z.coerce.number() }),
      query: z.object({ page: z.coerce.number(), range: z.object({ min: z.coerce.number() }) }),
    }).handle(async () => null);
    const params = { id: '1' };
    const query = { page: '5', range: { min: '0' } };

    await validateOnClient({ params, query }, getItems.schema.validation ?? {}, { fullSchema, endpoint: '/x' });
    deepStrictEqual(params, { id: '1' });
    deepStrictEqual(query, { page: '5', range: { min: '0' } });
  });

  it('Leaves the query as the caller gave it under Ajv options that edit the data', async () => {
    const listItems = procedure({ query: z.object({ page: z.coerce.number().default(1) }) }).handle(async () => null);
    // each query is one that an option edits in place: a default, a coerced string, an extra key
    const queries = [{}, { page: '5' }, { page: 5, sort: 'name' }];

    for (const options of [{ useDefaults: true }, { coerceTypes: true }, { removeAdditional: 'all' }]) {
      const withOptions = { ...fullSchema, meta: { $schema: '', config: { $schema: '', libs: { ajv: { options } } } } };
      for (const query of queries) {
        const given = structuredClone(query);
        await validateOnClient({ query }, listItems.schema.validation ?? {}, {
          fullSchema: withOptions,
          endpoint: '/x',
        });
        deepStrictEqual(query, given);
      }
    }
  });

  it('Validates a falsy body, and leaves a missing one alone', async () => {
    const cases: [unknown, object][] = [
      ['', { type: 'string', minLength: 1 }],
      [0, { type: 'number', minimum: 1 }],
      [false, { const: true }],
      [null, { type: 'object' }],
    ];

    for (const [body, schema] of cases) {
      await rejects(validateBody(body, { $schema, ...schema }), /Client-side validation failed\. Invalid body: data /);
    }
    await validateBody(undefined, { $schema, type: 'object' });
  });

  it('Compiles a schema once for every object with the same text', async () => {
    // the copy of Ajv that vovk-ajv itself loads
    const requireFromAjvPackage = createRequire(new URL('../index.js', import.meta.url));
    const AjvCore = requireFromAjvPackage('ajv/dist/core.js').default;
    const compile = AjvCore.prototype.compile;
    let compiles = 0;
    AjvCore.prototype.compile = function (this: unknown, ...args: unknown[]) {
      compiles++;
      return compile.apply(this, args);
    };
    // Ajv keeps every function it compiles, so a new object for each call must not compile again
    const schema = { $schema, type: 'object', properties: { name: { type: 'string', minLength: 2 } } };

    try {
      for (let i = 0; i < 5; i++) await validateBody({ name: 'ab' }, structuredClone(schema));
      await rejects(validateBody({ name: 'a' }, structuredClone(schema)), /data\/name must NOT have fewer than 2/);
    } finally {
      AjvCore.prototype.compile = compile;
    }

    strictEqual(compiles, 1);
  });

  it('Skips client-side validation where code generation from strings is disallowed', () => {
    // as in a browser whose CSP has no 'unsafe-eval'; a fresh process, since vovk-ajv makes its Ajv once
    const vovkAjv = new URL('../index.js', import.meta.url).href;
    const script = `
      const { validateOnClient } = await import(${JSON.stringify(vovkAjv)});
      console.warn = () => {};
      console.error = () => {};
      const schema = { $schema: '${$schema}', type: 'object', properties: { a: { type: 'string' } } };
      await validateOnClient({ body: { a: 'x' } }, { body: schema }, { fullSchema: { $schema: '', segments: {} }, endpoint: '/x' });
    `;
    const { status, stderr } = spawnSync(
      process.execPath,
      ['--disallow-code-generation-from-strings', '--input-type=module', '-e', script],
      { encoding: 'utf8' }
    );

    strictEqual(status, 0, stderr);
  });

  it('Warns once where code generation from strings is disallowed, and leaves every input to the server', () => {
    const vovkAjv = new URL('../index.js', import.meta.url).href;
    // an invalid body, then a form, which another Ajv instance would check
    const script = `
      const { validateOnClient } = await import(${JSON.stringify(vovkAjv)});
      const calls = [];
      for (const level of ['warn', 'error', 'log', 'info']) console[level] = () => calls.push(level);
      const schema = { $schema: '${$schema}', type: 'object', properties: { a: { type: 'string' } }, required: ['a'] };
      const options = { fullSchema: { $schema: '', segments: {} }, endpoint: '/x' };
      await validateOnClient({ body: { a: 1 } }, { body: schema }, options);
      await validateOnClient({ body: new FormData() }, { body: schema }, options);
      process.stdout.write(calls.join());
    `;
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      ['--disallow-code-generation-from-strings', '--input-type=module', '-e', script],
      { encoding: 'utf8' }
    );

    strictEqual(status, 0, stderr);
    // Ajv logs an error of its own when it fails to compile a schema
    strictEqual(stdout, 'warn');
  });

  it('Throws for an Ajv option that Ajv refuses', async () => {
    // only a failure to generate code skips validation
    const options = { keywords: ['type'] };
    const withOptions = { ...fullSchema, meta: { $schema: '', config: { $schema: '', libs: { ajv: { options } } } } };

    await rejects(
      validateOnClient(
        { body: {} },
        { body: { $schema, type: 'object' } },
        { fullSchema: withOptions, endpoint: '/x' }
      ),
      /Keyword type is already defined/
    );
  });

  it('Takes the allErrors option', async () => {
    const options = { allErrors: false };
    const withOptions = { ...fullSchema, meta: { $schema: '', config: { $schema: '', libs: { ajv: { options } } } } };
    const schema: VovkJSONSchemaBase = { $schema, type: 'object', required: ['a', 'b'] };

    await rejects(
      validateOnClient({ body: {} }, { body: schema }, { fullSchema: withOptions, endpoint: '/x' }),
      ({ message }: Error) => message.includes("property 'a'") && !message.includes("property 'b'")
    );
  });

  it('Checks multipleOf in decimal, as the server does', async () => {
    const schema = { $schema, type: 'number', multipleOf: 0.01 } as VovkJSONSchemaBase;
    const validate = (body: number) => validateOnClient({ body }, { body: schema }, { fullSchema, endpoint: '/x' });

    for (const price of [19.99, 4.35, 0.07, 20]) await validate(price);
    await rejects(validate(19.999), ({ message }: Error) => message.includes('multiple of 0.01'));
  });

  it('Never runs code from an errorMessage keyword', async () => {
    const holder = globalThis as { errorMessageRan?: string[] };
    // a key that is code when the validator writes it unquoted, and a message that makes it write the key
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a message template
    const template = '${/a}';
    const attack = (form: string) => ({ [`[globalThis.errorMessageRan.push('${form}')]`]: template });
    const isNumber = { type: 'number' };
    const schemas: Record<string, object> = {
      required: { type: 'object', required: ['z'], errorMessage: { required: attack('required') } },
      properties: {
        type: 'object',
        properties: { a: isNumber, ...Object.fromEntries(Object.keys(attack('properties')).map((k) => [k, isNumber])) },
        errorMessage: { properties: attack('properties') },
      },
      dependencies: {
        type: 'object',
        dependencies: { a: ['z'] },
        errorMessage: { dependencies: attack('dependencies') },
      },
      keyword: { type: 'object', required: ['z'], errorMessage: { ...attack('keyword'), required: template } },
    };
    holder.errorMessageRan = [];
    try {
      for (const [form, schema] of Object.entries(schemas)) {
        for (const type of ['body', 'query', 'params'] as const) {
          const call = (input: object) =>
            validateOnClient({ [type]: input }, { [type]: schema }, { fullSchema, endpoint: '/x' });
          const passing = form === 'properties' ? { a: 1 } : { a: 1, z: 1 };

          await call(passing);
          await rejects(call({ a: 'x' }), /Client-side validation failed/, `${form}, ${type}`);
        }
      }
      deepStrictEqual(holder.errorMessageRan, []);
    } finally {
      delete holder.errorMessageRan;
    }
  });

  it("Ignores a harmless errorMessage: the messages are Ajv's own", async () => {
    const schema = {
      $schema,
      type: 'object',
      properties: { name: { type: 'string', maxLength: 5, errorMessage: 'Too long' } },
      required: ['name'],
      errorMessage: { required: { name: 'Name it' } },
    };

    await validateBody({ name: 'Bob' }, schema);
    await rejects(validateBody({ name: 'Robert' }, schema), /data\/name must NOT have more than 5 characters/);
    await rejects(validateBody({}, schema), /data must have required property 'name'/);
  });

  it('Accepts the URLs and durations Zod accepts', async () => {
    const schema = z.toJSONSchema(z.object({ url: z.url(), duration: z.iso.duration() }));
    const urls = [
      'https://example.com',
      'https://example.com/ä',
      'https://例え.jp/',
      'https://example.com/a b',
      'https://example.com/?q=a|b',
      'https://example.com/%zz',
      'mailto:user@example.com',
    ];
    for (const url of urls) {
      strictEqual(z.url().safeParse(url).success, true, url);
      await validateBody({ url, duration: 'PT0.5S' }, schema);
    }
    for (const url of ['example.com', '/path', 'https://exa mple.com', 'http://[::1']) {
      strictEqual(z.url().safeParse(url).success, false, url);
      await rejects(validateBody({ url, duration: 'PT1H' }, schema), /data\/url must match format "uri"/, url);
    }
    for (const duration of ['P1D', 'PT1,5S', 'P2W']) await validateBody({ url: 'https://a.b', duration }, schema);
    await rejects(validateBody({ url: 'https://a.b', duration: 'P' }, schema), /must match format "duration"/);
  });

  it('Accepts the dates, times and emails the validation libraries accept', async () => {
    const check = (format: string, value: string) =>
      validateBody({ value }, { type: 'object', properties: { value: { type: 'string', format } } });
    const accepted: [string, string[]][] = [
      ['date-time', ['2026-01-01T10:30', '2026-01-01 10:30:05', '2026-01-01T10:30:05.123Z', '2026-01-01']],
      ['time', ['09:00', '09:00:30', '09:00:30.5+02:00']],
      ['email', ['user@example.com', 'юзер@пример.рф']],
    ];
    const refused: [string, string[]][] = [
      ['date-time', ['2026-13-01T10:30', '2026-02-30', '2026-01-01T25:00', 'today', '10:30']],
      ['time', ['24:00', '9:00', '09:60', 'noon']],
      ['email', ['user', 'user@', 'user@example', 'a b@example.com', 'a@b@example.com', 'user@example..com']],
    ];
    for (const [format, values] of accepted) for (const value of values) await check(format, value);
    for (const [format, values] of refused) {
      for (const value of values) await rejects(check(format, value), /must match format/, `${format} ${value}`);
    }
  });

  it('Leaves bytes of any kind to the server, as a Blob', async () => {
    const schema: VovkJSONSchemaBase = { type: 'string', format: 'binary' };
    const bytes = new Uint8Array([1, 2]);
    for (const body of [new Blob([bytes]), bytes, bytes.buffer, Buffer.from(bytes)]) await validateBody(body, schema);
  });
});
