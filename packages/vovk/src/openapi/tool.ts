import { createDecorator } from '../core/create-decorator.js';
import type { VovkToolOptions } from '../types/tools.js';

export const tool = createDecorator(null, {
  schema: (toolOptions: VovkToolOptions) => {
    return (handlerSchema) => {
      return {
        ...handlerSchema,
        operationObject: {
          ...handlerSchema?.operationObject,
          'x-tool': toolOptions,
        },
      };
    };
  },
});
