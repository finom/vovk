import { initSegment } from 'vovk';
import GuardedController, { GuardedOpenController, step } from '../../../../client/guarded-controller.ts';
import { errorFormat } from '../../../../lib/error-format.ts';

const controllers = {
  GuardedRPC: GuardedController,
  GuardedOpenRPC: GuardedOpenController,
};

export type Controllers = typeof controllers;

export const { GET, POST, PATCH, PUT, HEAD, OPTIONS, DELETE, QUERY } = initSegment({
  segmentName: 'guarded',
  emitSchema: true,
  controllers,
  decorators: [step('segment')],
  errorFormat,
});
