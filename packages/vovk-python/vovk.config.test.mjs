// @ts-check

// a third-party API mixed into the client; test_py fakes its server
const petstore = {
  openapi: '3.1.0',
  info: { title: 'Petstore', version: '1.0.0' },
  // the trailing slash must not end up doubled in the URL
  servers: [{ url: 'https://petstore.test/v1/' }],
  paths: {
    '/pets': {
      post: {
        operationId: 'createPets',
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { type: 'array', items: { $ref: '#/components/schemas/Pet' } } } },
        },
        responses: { 200: { description: 'ok' } },
      },
      // two content types make the body an anyOf without top-level properties
      put: {
        operationId: 'updatePet',
        requestBody: {
          required: true,
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/Pet' } },
            'application/x-www-form-urlencoded': { schema: { $ref: '#/components/schemas/Pet' } },
          },
        },
        responses: { 200: { description: 'ok' } },
      },
    },
    // a JavaScript pattern as a patternProperties key
    '/tags': {
      post: {
        operationId: 'createTags',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: { type: 'object', patternProperties: { '^\\p{L}+$': { type: 'string' } } },
            },
          },
        },
        responses: { 200: { description: 'ok' } },
      },
    },
    '/documents': {
      post: {
        operationId: 'createDocument',
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/Document' } } },
        },
        responses: { 200: { description: 'ok' } },
      },
    },
    '/pets/{petId}': {
      get: {
        operationId: 'getPet',
        parameters: [{ name: 'petId', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          200: { description: 'ok', content: { 'application/json': { schema: { $ref: '#/components/schemas/Pet' } } } },
        },
      },
    },
    // a tuple from a component, which the response refers to
    '/pets/{petId}/position': {
      get: {
        operationId: 'getPetPosition',
        parameters: [{ name: 'petId', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          200: {
            description: 'ok',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Position' } } },
          },
        },
      },
    },
    // a query and an urlencoded body in the styles the document declares
    '/styled': {
      get: {
        operationId: 'getStyled',
        parameters: [
          { name: 'tags', in: 'query', schema: { type: 'array', items: { type: 'string' } } },
          { name: 'ids', in: 'query', explode: false, schema: { type: 'array', items: { type: 'integer' } } },
          {
            name: 'filter',
            in: 'query',
            style: 'deepObject',
            explode: true,
            schema: { type: 'object', properties: { status: { type: 'string' }, tag: { type: 'string' } } },
          },
          {
            name: 'pipe',
            in: 'query',
            style: 'pipeDelimited',
            explode: false,
            schema: { type: 'array', items: { type: 'string' } },
          },
          {
            name: 'space',
            in: 'query',
            style: 'spaceDelimited',
            explode: false,
            schema: { type: 'array', items: { type: 'string' } },
          },
          { name: 'obj', in: 'query', schema: { type: 'object', properties: { k: { type: 'string' } } } },
          {
            name: 'criteria',
            in: 'query',
            content: { 'application/json': { schema: { type: 'object', properties: { k: { type: 'string' } } } } },
          },
          { name: 'limit', in: 'query', schema: { type: 'integer' } },
          { name: 'status', in: 'query', schema: { type: 'string' } },
          { name: 'vaccinated', in: 'query', schema: { type: 'boolean' } },
        ],
        // any JSON: the declared output type is Any
        responses: { 200: { description: 'ok', content: { 'application/json': { schema: {} } } } },
      },
      patch: {
        operationId: 'mergeStyled',
        requestBody: {
          required: true,
          content: {
            'application/merge-patch+json': { schema: { type: 'object', properties: { name: { type: 'string' } } } },
          },
        },
        responses: { 200: { description: 'ok' } },
      },
      post: {
        operationId: 'postStyled',
        requestBody: {
          required: true,
          content: {
            'application/x-www-form-urlencoded': {
              schema: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  metadata: { type: 'object', additionalProperties: true },
                  tags: { type: 'array', items: { type: 'string' } },
                },
              },
              encoding: { metadata: { style: 'deepObject', explode: true } },
            },
          },
        },
        responses: { 200: { description: 'ok' } },
      },
    },
    // a multipart body of a file alone, under a name that isn't a Python identifier
    '/pets/{petId}/photo': {
      post: {
        operationId: 'uploadPetPhoto',
        parameters: [{ name: 'petId', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'multipart/form-data': {
              schema: {
                type: 'object',
                required: ['pet-photo'],
                properties: { 'pet-photo': { type: 'string', format: 'binary' } },
              },
            },
          },
        },
        responses: { 200: { description: 'ok' } },
      },
    },
    // a body and a response that may be null, with a free-form object and a property the server never sends
    '/pets/{petId}/profile': {
      put: {
        operationId: 'updatePetProfile',
        parameters: [{ name: 'petId', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: ['object', 'null'],
                required: ['name', 'password'],
                properties: {
                  name: { type: 'string' },
                  extra: { type: 'object' },
                  password: { type: 'string', writeOnly: true },
                },
              },
            },
          },
        },
        responses: {
          200: {
            description: 'ok',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Profile' } } },
          },
        },
      },
    },
    // paths with a trailing slash, as FastAPI and Django declare them
    '/': { get: { operationId: 'getRoot', responses: { 200: { description: 'ok' } } } },
    '/slash/': { get: { operationId: 'getSlash', responses: { 200: { description: 'ok' } } } },
    '/slash/{id}/': {
      get: {
        operationId: 'getSlashItem',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
        responses: { 200: { description: 'ok' } },
      },
    },
    // a number and a boolean in the path
    '/pets/{petId}/vaccinated/{vaccinated}': {
      put: {
        operationId: 'setPetVaccinated',
        parameters: [
          { name: 'petId', in: 'path', required: true, schema: { type: 'number' } },
          { name: 'vaccinated', in: 'path', required: true, schema: { type: 'boolean' } },
        ],
        responses: { 200: { description: 'ok' } },
      },
    },
  },
  components: {
    schemas: {
      Pet: {
        type: 'object',
        required: ['name'],
        properties: { name: { type: 'string' }, tag: { type: 'string' } },
      },
      Position: { type: 'array', prefixItems: [{ type: 'number' }, { type: 'number' }], items: false },
      Profile: {
        type: ['object', 'null'],
        required: ['name', 'password'],
        properties: {
          name: { type: 'string' },
          extra: { type: 'object' },
          password: { type: 'string', writeOnly: true },
        },
      },
      // definitions that refer to themselves
      Json: {
        anyOf: [
          { type: 'string' },
          { type: 'number' },
          { type: 'boolean' },
          { type: 'null' },
          { type: 'array', items: { $ref: '#/components/schemas/Json' } },
          { type: 'object', additionalProperties: { $ref: '#/components/schemas/Json' } },
        ],
      },
      Tree: { type: 'object', properties: { children: { $ref: '#/components/schemas/Forest' } } },
      Forest: { type: 'array', items: { $ref: '#/components/schemas/Tree' } },
      Document: {
        type: 'object',
        required: ['data'],
        properties: { data: { $ref: '#/components/schemas/Json' }, tree: { $ref: '#/components/schemas/Tree' } },
      },
    },
  },
};

/** @type {import('vovk').VovkConfig} */
const vovkConfig = {
  logLevel: 'debug',
  outputConfig: {
    origin: `http://localhost:${process.env.PORT}`,
    segments: {
      // test_py fakes this origin
      client2: { origin: 'http://segment-origin.test', rootEntry: 'v2', segmentNameOverride: '' },
      petstore: {
        openAPIMixin: {
          source: { object: petstore },
          getModuleName: 'PetstoreAPI',
          getMethodName: 'auto',
          // where its error bodies hold the message
          errorMessageKey: 'error.reason',
        },
      },
    },
  },
  clientTemplateDefs: {
    py: {
      extends: 'py',
      composedClient: {
        outDir: '../packages/vovk-python/test_py/generated_python_client',
      },
      outputConfig: {
        package: {
          name: 'test_generated_python_client',
          version: '0.0.1',
          license: 'MIT',
          description: 'Vovk Python Client',
          // as npm writes them
          repository: { type: 'git', url: 'git+https://github.com/finom/vovk.git', directory: 'packages/vovk-python' },
          homepage: 'https://vovk.dev/python',
          bugs: { url: 'https://github.com/finom/vovk/issues' },
        },
      },
    },
  },
  composedClient: {
    fromTemplates: ['py'],
  },
};

export default vovkConfig;
