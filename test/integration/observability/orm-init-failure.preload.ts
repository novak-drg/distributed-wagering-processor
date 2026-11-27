import { MikroORM } from '@mikro-orm/core';

// Preloaded into the entry point by the startup failure test: the ORM provider's factory fails, as
// an ORM that cannot be configured would, with ORM_INIT_FAILURE as the error message.

const message = process.env.ORM_INIT_FAILURE ?? 'the ORM could not be configured';

(MikroORM as unknown as { init: () => Promise<never> }).init = async () => {
  throw new Error(message);
};
