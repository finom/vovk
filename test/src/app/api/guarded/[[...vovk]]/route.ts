import { initSegment } from 'vovk';
import GuardedController, { GuardedOpenController, step } from '../../../../client/guarded-controller.ts';
import { errorFormat } from '../../../../lib/error-format.ts';

const controllers = {
  GuardedRPC: GuardedController,
  GuardedOpenRPC: GuardedOpenController,
};

export type Controllers = typeof controllers;

// QUERY joins this list once Next.js serves the method: today its build refuses a route file that exports it
export const { GET, POST, PATCH, PUT, HEAD, OPTIONS, DELETE } = initSegment({
  segmentName: 'guarded',
  emitSchema: true,
  controllers,
  decorators: [step('segment')],
  errorFormat,
});
