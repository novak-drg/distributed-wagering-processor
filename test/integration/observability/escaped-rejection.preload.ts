import { MikroORM } from '@mikro-orm/core';

// Preloaded into the entry point by the escaped error test: the ORM provider's factory leaves a
// rejected promise that nothing handles (as a library's stray promise would), with
// ESCAPED_REJECTION as the error message, and never settles itself.

const message = process.env.ESCAPED_REJECTION ?? 'a promise nobody handled';

(MikroORM as unknown as { init: () => Promise<never> }).init = () => {
  void Promise.reject(new Error(message));
  return new Promise<never>(() => {});
};
