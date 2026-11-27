import { z } from 'zod';
import { storableTextSchema } from '../../http/validation.ts';
import {
  idempotencyKeySchema,
  submitWagerTransactionBodySchema,
} from '../http/wager-transaction.schemas.ts';

export const WAGER_TRANSACTION_REQUESTED = 'WagerTransactionRequested';

/** inbox_messages.message_id is varchar(255). */
const MESSAGE_ID_MAX_LENGTH = 255;

/** A WagerTransactionRequested message. Unknown fields and null in place of a field are refused. */
export const wagerTransactionMessageSchema = z.strictObject({
  messageId: storableTextSchema(MESSAGE_ID_MAX_LENGTH),
  type: z.literal(WAGER_TRANSACTION_REQUESTED),
  occurredAt: z.iso.datetime({ offset: true }),
  data: submitWagerTransactionBodySchema.extend({ idempotencyKey: idempotencyKeySchema }),
});
