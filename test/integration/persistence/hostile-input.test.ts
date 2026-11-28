import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { InboxMessage } from '../../../src/messaging/domain/inbox-message.ts';
import { OutboxMessage } from '../../../src/messaging/domain/outbox-message.ts';
import { MikroOrmInboxRepository } from '../../../src/messaging/infrastructure/persistence/mikro-orm-inbox.repository.ts';
import { MikroOrmOutboxRepository } from '../../../src/messaging/infrastructure/persistence/mikro-orm-outbox.repository.ts';
import {
  DomainError,
  DuplicateTransactionError,
  PersistenceError,
} from '../../../src/shared/errors.ts';
import { IntegrationEvent } from '../../../src/shared/integration-event.ts';
import { Money } from '../../../src/shared/money.ts';
import { computePayloadHash } from '../../../src/wagering/application/payload-hash.ts';
import { WagerTransaction } from '../../../src/wagering/domain/wager-transaction.ts';
import { WagerTransactionKind } from '../../../src/wagering/domain/wager-transaction-kind.ts';
import { WagerTransactionStatus } from '../../../src/wagering/domain/wager-transaction-status.ts';
import { MikroOrmWagerTransactionRepository } from '../../../src/wagering/infrastructure/persistence/mikro-orm-wager-transaction.repository.ts';
import { Wallet } from '../../../src/wallet/domain/wallet.ts';
import { MikroOrmWalletRepository } from '../../../src/wallet/infrastructure/persistence/mikro-orm-wallet.repository.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { newId, payloadHash } from '../support/fixtures.ts';

// MikroORM 7.2.12 escapes values on the client and sends finished SQL, so that escape
// is all that stands between a text value and the statement. Each hostile text goes in through a
// repository and must come back identical, with no other effect on the database. The checks below
// never put a hostile text into SQL themselves: rows are keyed by id or by the hex of their bytes.

const CURRENCY = 'BRL';
const CONSUMER = 'wager-transactions-consumer';
const AT = new Date('2026-11-26T12:00:00.123Z');
const LATER = new Date('2026-11-26T12:00:05.456Z');
const FAR_FUTURE = new Date('2100-01-01T00:00:00.000Z');

const EXPECTED_TABLES = [
  'inbox_messages',
  'outbox_messages',
  'schema_migrations',
  'system_ledger_entries',
  'wager_transactions',
  'wallet_ledger_entries',
  'wallets',
];

const HOSTILE_TEXTS: ReadonlyArray<readonly [label: string, text: string]> = [
  ['a single quote', "it's"],
  ['two single quotes', "''"],
  ['a double quote', 'say "hi"'],
  ['a backslash', 'C:\\temp\\new'],
  ['a backslash before a quote', "\\'"],
  ['a trailing backslash', 'ends with \\'],
  // Would turn into "A" and a newline if it ever landed in an E'' string with single backslashes.
  ['an E-string escape sequence', "E'\\x41\\n'"],
  ['a question mark', '?'],
  ['two question marks', '??'],
  ['an escaped question mark', '\\?'],
  ['a positional parameter', '$1'],
  ['a dollar quote', '$$'],
  ['a statement end and a comment', ';--'],
  ['a DROP TABLE injection', "'; DROP TABLE wallets; --"],
  ['a block comment', '/* */'],
  ['a newline and a tab', 'line one\nline\ttwo'],
  ['LIKE wildcards', '100%_off'],
  ['a named parameter', ':name'],
  // Arabic "marhaban", then a right-to-left override before Latin letters.
  ['accents, emoji and right-to-left text', 'ação Ñandú 🐒👩‍💻 مرحبا \u202Eabc'],
  ['all of them at once', "x' ?? \\? $1 $$ ;-- /* :name %_ \"\n\t\\'"],
];

/** `count` code points cycling through `pattern`. PostgreSQL measures varchar(n) in characters. */
function textOfLength(pattern: string, count: number): string {
  const characters = [...pattern];
  return Array.from({ length: count }, (_, index) => characters[index % characters.length]).join(
    '',
  );
}

// The emoji is one character for PostgreSQL and two UTF-16 units for JavaScript.
const LENGTH_PATTERN = "'\\?;🐒";
const AT_100 = textOfLength(LENGTH_PATTERN, 100);
const AT_255 = textOfLength(LENGTH_PATTERN, 255);

interface HostileCase {
  label: string;
  /** For the varchar(100) columns and the payload. */
  short: string;
  /** For idempotency_key and message_id, the varchar(255) columns. */
  long: string;
}

const CASES: HostileCase[] = [
  ...HOSTILE_TEXTS.map(([label, text]) => ({ label, short: text, long: text })),
  { label: 'texts at the maximum length of each column', short: AT_100, long: AT_255 },
];

/** Searched for but never stored; a tautology that reached the SQL would match stored rows. */
const NEVER_STORED = [
  "' OR '1'='1",
  "' OR 1=1 --",
  "') OR ('1'='1",
  "\\' OR 1=1 --",
  "' OR '' = '",
  '%',
  '_',
];

const NUL_TEXT = 'before\u0000after';

let db: TestDatabase;
let wallets: MikroOrmWalletRepository;
let transactions: MikroOrmWagerTransactionRepository;
let inbox: MikroOrmInboxRepository;
let outbox: MikroOrmOutboxRepository;

beforeAll(async () => {
  db = await createTestDatabase();
  wallets = new MikroOrmWalletRepository(db.runner);
  transactions = new MikroOrmWagerTransactionRepository(db.runner);
  inbox = new MikroOrmInboxRepository(db.runner);
  outbox = new MikroOrmOutboxRepository(db.runner);
});

afterAll(async () => {
  await db?.drop();
});

function brl(amount: string): Money {
  return Money.from({ amount, currency: CURRENCY });
}

/** The error `work` rejects with. Fails the test when it resolves. */
async function failureOf(work: Promise<unknown>): Promise<unknown> {
  try {
    await work;
  } catch (error) {
    return error;
  }
  throw new Error('expected this to fail');
}

function sqlState(error: unknown): unknown {
  return (error as { code?: unknown }).code;
}

function hex(text: string): string {
  return Buffer.from(text, 'utf8').toString('hex');
}

// ---- database snapshot ---------------------------------------------------------------------

type Table =
  | 'wallets'
  | 'wager_transactions'
  | 'wallet_ledger_entries'
  | 'system_ledger_entries'
  | 'inbox_messages'
  | 'outbox_messages';

// Computed in SQL from the stored bytes, so taking a snapshot never sends a hostile text.
const ROW_KEYS: Record<Table, string> = {
  wallets: 'id::text',
  wager_transactions: 'id::text',
  wallet_ledger_entries: 'id::text',
  system_ledger_entries: 'wallet_entry_id::text',
  inbox_messages:
    "encode(convert_to(consumer_name, 'UTF8'), 'hex') || '/' || encode(convert_to(message_id, 'UTF8'), 'hex')",
  outbox_messages: 'id::text',
};
const TABLES = Object.keys(ROW_KEYS) as Table[];

function inboxKey(consumerName: string, messageId: string): string {
  return `${hex(consumerName)}/${hex(messageId)}`;
}

interface DatabaseSnapshot {
  tables: string[];
  triggers: number;
  /** Per table: row key to the md5 of the whole row as text. */
  rows: Record<Table, Map<string, string>>;
}

async function snapshot(): Promise<DatabaseSnapshot> {
  const tables = await db.sql<{ name: string }>(
    "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name",
  );
  const [triggers] = await db.sql<{ count: number }>(
    'SELECT count(*)::integer AS count FROM pg_trigger WHERE NOT tgisinternal',
  );
  const rows = {} as Record<Table, Map<string, string>>;
  for (const table of TABLES) {
    const found = await db.sql<{ key: string; digest: string }>(
      `SELECT ${ROW_KEYS[table]} AS key, md5(t::text) AS digest FROM ${table} t`,
    );
    rows[table] = new Map(found.map((row) => [row.key, row.digest]));
  }
  return { tables: tables.map((row) => row.name), triggers: triggers?.count ?? -1, rows };
}

/**
 * Nothing changed but `added`: the same tables and triggers, every earlier row byte for byte, and
 * exactly these new rows.
 */
async function expectOnly(
  before: DatabaseSnapshot,
  added: Partial<Record<Table, string[]>> = {},
): Promise<void> {
  const after = await snapshot();
  expect(after.tables).toEqual(EXPECTED_TABLES);
  expect(after.triggers).toBe(before.triggers);
  for (const table of TABLES) {
    const was = before.rows[table];
    const now = after.rows[table];
    const expectedNew = [...(added[table] ?? [])].sort();
    const changed = [...was].filter(([key, digest]) => now.get(key) !== digest).map(([key]) => key);
    const appeared = [...now.keys()].filter((key) => !was.has(key)).sort();
    expect({ table, changed, appeared, rows: now.size }).toEqual({
      table,
      changed: [],
      appeared: expectedNew,
      rows: was.size + expectedNew.length,
    });
  }
}

// ---- domain objects ------------------------------------------------------------------------

function zeroWallet(playerId: string): Wallet {
  return Wallet.open({ id: newId(), playerId, initialBalance: Money.zero(CURRENCY), at: AT })
    .wallet;
}

/** A wallet with an ordinary playerId, to own the hostile transactions. */
async function plainWallet(): Promise<Wallet> {
  const wallet = zeroWallet(`player-${newId()}`);
  await db.runner.run(() => wallets.insert(wallet));
  return wallet;
}

/**
 * A PENDING REFUND whose every text column holds the hostile text. Rehydrated: create() refuses a
 * transaction whose reference is its own external id.
 */
function hostileTransaction(owner: Wallet, short: string, long: string): WagerTransaction {
  const fields = {
    providerId: short,
    externalTransactionId: short,
    playerId: short,
    walletId: owner.id,
    roundId: short,
    gameId: short,
    kind: WagerTransactionKind.Refund,
    money: brl('10.00'),
    referenceExternalTransactionId: short,
  };
  return WagerTransaction.rehydrate({
    id: newId(),
    ...fields,
    idempotencyKey: long,
    payloadHash: computePayloadHash(fields),
    createdAt: AT,
    status: WagerTransactionStatus.Pending,
    attempts: 0,
  });
}

function fieldsOf(transaction: WagerTransaction | undefined) {
  return transaction === undefined
    ? undefined
    : {
        id: transaction.id,
        providerId: transaction.providerId,
        externalTransactionId: transaction.externalTransactionId,
        idempotencyKey: transaction.idempotencyKey,
        payloadHash: transaction.payloadHash,
        walletId: transaction.walletId,
        playerId: transaction.playerId,
        roundId: transaction.roundId,
        gameId: transaction.gameId,
        kind: transaction.kind,
        money: transaction.money.toJSON(),
        referenceExternalTransactionId: transaction.referenceExternalTransactionId,
        createdAt: transaction.createdAt.toISOString(),
        status: transaction.status,
      };
}

function inboxState(message: InboxMessage | undefined) {
  return message === undefined
    ? undefined
    : {
        consumerName: message.consumerName,
        messageId: message.messageId,
        payloadHash: message.payloadHash,
        receivedAt: message.receivedAt.toISOString(),
        processedAt: message.processedAt?.toISOString(),
      };
}

function hostileData(short: string, long: string): Record<string, unknown> {
  return {
    [short]: short,
    text: long,
    list: [short, long, { [short]: [short] }],
    nested: { [long]: { [short]: long } },
  };
}

class HostileTextRecorded extends IntegrationEvent<Record<string, unknown>> {
  readonly eventType = 'HostileTextRecorded';
  readonly version = 1;

  constructor(short: string, long: string) {
    super({
      eventId: newId(),
      aggregateId: newId(),
      correlationId: short,
      causationId: long,
      occurredAt: AT,
      data: hostileData(short, long),
    });
  }
}

// ---- reads that bypass the repositories ----------------------------------------------------

async function walletPlayerId(walletId: string): Promise<string | undefined> {
  const [row] = await db.sql<{ player_id: string }>('SELECT player_id FROM wallets WHERE id = ?', [
    walletId,
  ]);
  return row?.player_id;
}

async function transactionTexts(transactionId: string) {
  const [row] = await db.sql(
    `SELECT provider_id, external_transaction_id, idempotency_key, player_id, round_id, game_id,
            reference_external_transaction_id
       FROM wager_transactions WHERE id = ?`,
    [transactionId],
  );
  return row;
}

async function inboxTexts(consumerName: string, messageId: string) {
  return db.sql(
    `SELECT consumer_name, message_id FROM inbox_messages
      WHERE encode(convert_to(consumer_name, 'UTF8'), 'hex') = ?
        AND encode(convert_to(message_id, 'UTF8'), 'hex') = ?`,
    [hex(consumerName), hex(messageId)],
  );
}

async function outboxPayload(id: string): Promise<unknown> {
  const [row] = await db.sql<{ payload: string }>(
    'SELECT payload::text AS payload FROM outbox_messages WHERE id = ?',
    [id],
  );
  return row === undefined ? undefined : JSON.parse(row.payload);
}

// ---- tests ---------------------------------------------------------------------------------

for (const { label, short, long } of CASES) {
  describe(`hostile text: ${label}`, () => {
    it('round-trips as a wallet playerId through insert, findById and lockById', async () => {
      const before = await snapshot();
      const wallet = zeroWallet(short);

      await db.runner.run(() => wallets.insert(wallet));

      expect((await wallets.findById(wallet.id))?.playerId).toBe(short);
      expect((await db.runner.run(() => wallets.lockById(wallet.id)))?.playerId).toBe(short);
      expect(await walletPlayerId(wallet.id)).toBe(short);
      await expectOnly(before, { wallets: [wallet.id] });
    });

    it('round-trips in every text column of a transaction, found by both lookups', async () => {
      const owner = await plainWallet();
      const before = await snapshot();
      // Nothing is stored under these texts yet: the lookups find nothing and raise nothing.
      expect(await transactions.findByIdempotencyKey(long)).toBeUndefined();
      expect(await transactions.findByProviderAndExternalId(short, short)).toBeUndefined();
      const transaction = hostileTransaction(owner, short, long);

      await db.runner.run(() => transactions.insert(transaction));

      const expected = fieldsOf(transaction);
      expect(fieldsOf(await transactions.findById(transaction.id))).toStrictEqual(expected);
      expect(fieldsOf(await transactions.findByIdempotencyKey(long))).toStrictEqual(expected);
      expect(fieldsOf(await transactions.findByProviderAndExternalId(short, short))).toStrictEqual(
        expected,
      );
      expect(await transactionTexts(transaction.id)).toEqual({
        provider_id: short,
        external_transaction_id: short,
        idempotency_key: long,
        player_id: short,
        round_id: short,
        game_id: short,
        reference_external_transaction_id: short,
      });
      await expectOnly(before, { wager_transactions: [transaction.id] });
    });

    it('round-trips as the inbox keys through insertIfAbsent, find and markProcessed', async () => {
      const before = await snapshot();
      expect(await inbox.find(short, long)).toBeUndefined();
      const message = InboxMessage.receive({
        consumerName: short,
        messageId: long,
        payloadHash: payloadHash(),
        receivedAt: AT,
      });

      expect(await db.runner.run(() => inbox.insertIfAbsent(message))).toBe(true);
      expect(inboxState(await inbox.find(short, long))).toEqual(inboxState(message));
      const redelivered = InboxMessage.receive({
        consumerName: short,
        messageId: long,
        payloadHash: payloadHash(),
        receivedAt: LATER,
      });
      expect(await db.runner.run(() => inbox.insertIfAbsent(redelivered))).toBe(false);
      message.markProcessed(LATER);
      // The guarded UPDATE must match this one row by the hostile key, and no other.
      await db.runner.run(() => inbox.markProcessed(message));

      expect(inboxState(await inbox.find(short, long))).toEqual(inboxState(message));
      expect(await inboxTexts(short, long)).toEqual([{ consumer_name: short, message_id: long }]);
      await expectOnly(before, { inbox_messages: [inboxKey(short, long)] });
    });

    it('round-trips in outbox payload keys and values through insertAll and claimDue', async () => {
      const before = await snapshot();
      const message = OutboxMessage.enqueue(new HostileTextRecorded(short, long));
      expect(message.payload.data).toStrictEqual(hostileData(short, long));

      await db.runner.run(() => outbox.insertAll([message]));

      const claimed = await db.runner.run(() => outbox.claimDue(FAR_FUTURE, 1_000));
      expect(claimed.find((row) => row.id === message.id)?.payload).toStrictEqual(message.payload);
      expect(await outboxPayload(message.id)).toStrictEqual(message.payload);
      await expectOnly(before, { outbox_messages: [message.id] });
    });
  });
}

describe('lookups for hostile texts that were never stored', () => {
  it('find nothing and raise nothing, while rows a tautology would match exist', async () => {
    const owner = await plainWallet();
    const stored = WagerTransaction.create({
      id: newId(),
      providerId: 'provider-a',
      externalTransactionId: `ext-${newId()}`,
      idempotencyKey: `provider-a:${newId()}`,
      payloadHash: payloadHash(),
      walletId: owner.id,
      playerId: owner.playerId,
      roundId: 'round-1',
      gameId: 'game-1',
      kind: WagerTransactionKind.Bet,
      money: brl('10.00'),
      createdAt: AT,
    });
    const message = InboxMessage.receive({
      consumerName: CONSUMER,
      messageId: `msg-${newId()}`,
      payloadHash: payloadHash(),
      receivedAt: AT,
    });
    await db.runner.run(async () => {
      await transactions.insert(stored);
      await inbox.insertIfAbsent(message);
    });
    const before = await snapshot();

    for (const text of NEVER_STORED) {
      expect(await transactions.findByIdempotencyKey(text)).toBeUndefined();
      expect(await transactions.findByProviderAndExternalId(text, text)).toBeUndefined();
      expect(await transactions.findByProviderAndExternalId('provider-a', text)).toBeUndefined();
      expect(await transactions.findById(text)).toBeUndefined();
      expect(await inbox.find(text, text)).toBeUndefined();
      expect(await inbox.find(CONSUMER, text)).toBeUndefined();
    }

    // The rows are there and still found by their real keys.
    expect((await transactions.findByIdempotencyKey(stored.idempotencyKey))?.id).toBe(stored.id);
    expect((await inbox.find(CONSUMER, message.messageId))?.payloadHash).toBe(message.payloadHash);
    await expectOnly(before);
  });
});

describe('one character past the column length', () => {
  it('counts characters, not UTF-16 units: the maximum-length texts above really are at the limit', () => {
    expect([...AT_100]).toHaveLength(100);
    expect([...AT_255]).toHaveLength(255);
    expect(AT_100.length).toBeGreaterThan(100);
    expect(AT_255.length).toBeGreaterThan(255);
  });

  it('is refused with 22001 by every repository, and nothing is stored', async () => {
    const owner = await plainWallet();
    const before = await snapshot();
    const past100 = textOfLength(LENGTH_PATTERN, 101);
    const past255 = textOfLength(LENGTH_PATTERN, 256);
    const longExternalId = hostileTransaction(owner, past100, `key-${newId()}`);
    const longKey = hostileTransaction(owner, `ext-${newId()}`, past255);
    const inboxMessage = (consumerName: string, messageId: string) =>
      InboxMessage.receive({ consumerName, messageId, payloadHash: payloadHash(), receivedAt: AT });

    const errors = [
      await failureOf(db.runner.run(() => wallets.insert(zeroWallet(past100)))),
      await failureOf(db.runner.run(() => transactions.insert(longExternalId))),
      await failureOf(db.runner.run(() => transactions.insert(longKey))),
      await failureOf(db.runner.run(() => inbox.insertIfAbsent(inboxMessage(past100, 'msg-1')))),
      await failureOf(db.runner.run(() => inbox.insertIfAbsent(inboxMessage(CONSUMER, past255)))),
    ];

    for (const error of errors) {
      expect(error).toBeInstanceOf(PersistenceError);
    }
    expect(errors.map(sqlState)).toEqual(Array(5).fill('22001'));
    await expectOnly(before);
  });
});

// PostgreSQL text cannot hold U+0000: because the SQL is finished on the client, a NUL would
// travel inside the query text and the server would refuse the whole message with 08P01, an error
// of the connection class. A lone surrogate becomes U+FFFD on the way to UTF-8, so two different
// texts would be stored as the same one. The mappers refuse both before any SQL, and the lookups
// answer "not found" without asking, since no row can hold such a text.
const UNSTORABLE_TEXTS: ReadonlyArray<readonly [label: string, text: string]> = [
  ['the NUL character', NUL_TEXT],
  ['a lone high surrogate', 'before\uD800after'],
  ['a lone low surrogate', 'before\uDFFFafter'],
];

/** Ends a run with a rollback, carrying what the work saw. */
class RolledBack extends Error {
  override readonly name = 'RolledBack';

  constructor(readonly seen: unknown) {
    super('rolled back on purpose');
  }
}

/**
 * The error `write` rejects with inside a run, after which the transaction must still take a
 * statement: one refused by PostgreSQL would have aborted it, so this proves no SQL was sent.
 */
async function refusedBeforeSql(write: () => Promise<unknown>): Promise<unknown> {
  return db.runner.run(async () => {
    const error = await failureOf(write());
    await db.runner.transactionalEntityManager().execute('SELECT 1');
    return error;
  });
}

/** The mapper's own Error, which names the column and repeats no part of the refused text. */
function expectMapperRefusal(error: unknown, column: string): void {
  expect(error).toBeInstanceOf(Error);
  expect(error).not.toBeInstanceOf(PersistenceError);
  expect(error).not.toBeInstanceOf(DomainError);
  expect((error as Error).message).toContain(column);
  expect((error as Error).message).not.toMatch(/before|after|collide/);
}

for (const [label, text] of UNSTORABLE_TEXTS) {
  describe(`text the database would not keep unchanged: ${label}`, () => {
    it('is refused in a wallet playerId before any SQL, and nothing is stored', async () => {
      const before = await snapshot();

      const error = await refusedBeforeSql(() => wallets.insert(zeroWallet(text)));

      expectMapperRefusal(error, 'wallets.player_id');
      await expectOnly(before);
    });

    it('is refused in the transaction text columns before any SQL, and nothing is stored', async () => {
      const owner = await plainWallet();
      const before = await snapshot();

      const everywhere = await refusedBeforeSql(() =>
        transactions.insert(hostileTransaction(owner, text, text)),
      );
      const keyOnly = await refusedBeforeSql(() =>
        transactions.insert(hostileTransaction(owner, `plain-${newId()}`, text)),
      );

      expectMapperRefusal(everywhere, 'wager_transactions.provider_id');
      expectMapperRefusal(keyOnly, 'wager_transactions.idempotency_key');
      await expectOnly(before);
    });

    it('is refused in the inbox keys before any SQL, and nothing is stored', async () => {
      const before = await snapshot();
      const message = (consumerName: string, messageId: string) =>
        InboxMessage.receive({
          consumerName,
          messageId,
          payloadHash: payloadHash(),
          receivedAt: AT,
        });

      const asConsumer = await refusedBeforeSql(() =>
        inbox.insertIfAbsent(message(text, `msg-${newId()}`)),
      );
      const asMessageId = await refusedBeforeSql(() =>
        inbox.insertIfAbsent(message(CONSUMER, text)),
      );

      expectMapperRefusal(asConsumer, 'inbox_messages.consumer_name');
      expectMapperRefusal(asMessageId, 'inbox_messages.message_id');
      await expectOnly(before);
    });

    it('makes every lookup return undefined without querying', async () => {
      const lookups = [
        () => transactions.findByIdempotencyKey(text),
        () => transactions.findByProviderAndExternalId(text, 'ext-1'),
        () => transactions.findByProviderAndExternalId('provider-a', text),
        () => inbox.find(text, 'msg-1'),
        () => inbox.find(CONSUMER, text),
      ];

      // An aborted transaction refuses every statement, so undefined from each lookup below
      // proves that none of them sent SQL.
      const aborted = await failureOf(
        db.runner.run(async () => {
          await db.runner
            .transactionalEntityManager()
            .execute('SELECT 1/0')
            .catch(() => undefined);
          const seen: unknown[] = [];
          for (const lookup of lookups) {
            seen.push(await lookup());
          }
          throw new RolledBack(seen);
        }),
      );
      const outside = await Promise.all(lookups.map((lookup) => lookup()));

      expect(aborted).toBeInstanceOf(RolledBack);
      expect((aborted as RolledBack).seen).toEqual(Array(lookups.length).fill(undefined));
      expect(outside).toEqual(Array(lookups.length).fill(undefined));
    });
  });
}

describe('two texts that differ only in a lone surrogate', () => {
  const HIGH = 'collide-\uD800';
  const OTHER_HIGH = 'collide-\uDBFF';
  const REPLACEMENT = 'collide-�';

  it('are both refused instead of being stored as the same key', async () => {
    const owner = await plainWallet();
    const before = await snapshot();

    const errors = [
      await refusedBeforeSql(() =>
        transactions.insert(hostileTransaction(owner, `ext-${newId()}`, HIGH)),
      ),
      await refusedBeforeSql(() =>
        transactions.insert(hostileTransaction(owner, `ext-${newId()}`, OTHER_HIGH)),
      ),
    ];

    // Stored as text they would both be "collide-" and U+FFFD, and the second a duplicate.
    for (const error of errors) {
      expect(error).not.toBeInstanceOf(DuplicateTransactionError);
      expectMapperRefusal(error, 'wager_transactions.idempotency_key');
    }
    await expectOnly(before);
  });

  it('never find a row whose key holds the replacement character itself', async () => {
    const owner = await plainWallet();
    const before = await snapshot();
    const stored = hostileTransaction(owner, `ext-${newId()}`, REPLACEMENT);
    const message = InboxMessage.receive({
      consumerName: REPLACEMENT,
      messageId: REPLACEMENT,
      payloadHash: payloadHash(),
      receivedAt: AT,
    });

    const outcome = await failureOf(
      db.runner.run(async () => {
        await transactions.insert(stored);
        await inbox.insertIfAbsent(message);
        throw new RolledBack({
          byReplacement: (await transactions.findByIdempotencyKey(REPLACEMENT))?.id,
          byLoneHigh: await transactions.findByIdempotencyKey(HIGH),
          byOtherHigh: await transactions.findByIdempotencyKey(OTHER_HIGH),
          inboxByReplacement: (await inbox.find(REPLACEMENT, REPLACEMENT))?.messageId,
          inboxByLoneHigh: await inbox.find(HIGH, HIGH),
        });
      }),
    );

    expect(outcome).toBeInstanceOf(RolledBack);
    expect((outcome as RolledBack).seen).toEqual({
      byReplacement: stored.id,
      byLoneHigh: undefined,
      byOtherHigh: undefined,
      inboxByReplacement: REPLACEMENT,
      inboxByLoneHigh: undefined,
    });
    await expectOnly(before);
  });
});

// jsonb refuses the \u0000 escape with 22P05.
describe('the NUL character in the outbox payload', () => {
  it('is refused as a payload value and as a payload key with 22P05, and nothing is stored', async () => {
    const before = await snapshot();
    const asValue = OutboxMessage.enqueue(new HostileTextRecorded('plain', 'plain'));
    const asKey = OutboxMessage.enqueue(new HostileTextRecorded(NUL_TEXT, 'plain'));
    const valueOnly = OutboxMessage.rehydrate({
      id: newId(),
      aggregateId: newId(),
      eventType: 'HostileTextRecorded',
      payload: { note: NUL_TEXT },
      occurredAt: AT,
      attempts: 0,
    });

    const errors = [
      await failureOf(db.runner.run(() => outbox.insertAll([asValue, valueOnly]))),
      await failureOf(db.runner.run(() => outbox.insertAll([asKey]))),
    ];

    for (const error of errors) {
      expect(error).toBeInstanceOf(PersistenceError);
    }
    expect(errors.map(sqlState)).toEqual(['22P05', '22P05']);
    await expectOnly(before);
  });

  it('leaves every pooled connection usable after the refusals', async () => {
    const owner = await plainWallet();

    // More transactions than the pool has connections, so each pooled connection serves one.
    const seen = await Promise.all(
      Array.from({ length: 20 }, () => db.runner.run(() => wallets.findById(owner.id))),
    );

    expect(seen.map((wallet) => wallet?.id)).toEqual(Array(20).fill(owner.id));
  });
});

describe('the schema after every hostile write', () => {
  it('still has exactly its tables and the expected rows', async () => {
    const after = await snapshot();

    expect(after.tables).toEqual(EXPECTED_TABLES);
    // One hostile wallet per case, plus the plain owners.
    expect(
      [...(await db.sql<{ player_id: string }>('SELECT player_id FROM wallets'))].filter((row) =>
        CASES.some((testCase) => testCase.short === row.player_id),
      ),
    ).toHaveLength(CASES.length);
    expect(after.rows.wager_transactions.size).toBe(CASES.length + 1);
    expect(after.rows.inbox_messages.size).toBe(CASES.length + 1);
    expect(after.rows.outbox_messages.size).toBe(CASES.length);
    expect(after.rows.wallet_ledger_entries.size).toBe(0);
    expect(after.rows.system_ledger_entries.size).toBe(0);
  });
});
