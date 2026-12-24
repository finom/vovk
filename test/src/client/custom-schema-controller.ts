import { createDecorator, get } from 'vovk';

const custom = createDecorator(null, {
  schema: (hello: 'world') => {
    return (handlerSchema) => {
      return {
        ...handlerSchema,
        misc: {
          ...handlerSchema?.misc,
          hello,
        },
      };
    };
  },
});

export default class CustomSchemaController {
  // The endpoint itself isn't going to be tested, it modifies .vovk.json that in its turn is tested
  @get.auto()
  @custom('world')
  static getWithCustomSchema() {
    return null;
  }
}
