export type LogFields = Readonly<Record<string, unknown>>;

/**
 * Structured logger for use cases. Fields never carry playerId, amounts, balances or idempotency
 * keys. The correlationId is added by the implementation, not passed here.
 */
export interface ApplicationLogger {
  debug(fields: LogFields, message: string): void;
  info(fields: LogFields, message: string): void;
  warn(fields: LogFields, message: string): void;
  error(fields: LogFields, message: string): void;
}

export const APPLICATION_LOGGER = Symbol('ApplicationLogger');
