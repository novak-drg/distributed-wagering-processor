import type { SQSClient } from '@aws-sdk/client-sqs';
import { loadConfig } from '../src/config/env.schema.ts';
import { QueueUrls } from '../src/messaging/sqs/queue-urls.ts';
import { createSqsClient } from '../src/messaging/sqs/sqs.client.ts';
import { failureOf, parseLimit, type RedriveSummary, redrive } from './dead-letter-redrive.ts';

// bun run dlq:redrive -- [--limit <n>]: moves dead letters back to the wager queue (see
// dead-letter-redrive.ts) and prints one JSON line of what moved; a failure adds an error line.
// Bad arguments or configuration print only the error line: the run never started.

async function main(): Promise<void> {
  const summary: RedriveSummary = { moved: 0, reasons: {} };
  let client: SQSClient | undefined;
  let started = false;
  try {
    const limit = parseLimit(process.argv.slice(2));
    // On the host this needs the .env file, as the setup script does.
    const config = loadConfig(process.env);
    started = true;
    // Without tracing, whose send span would replace the trace context a dead letter carries.
    client = createSqsClient({ aws: config.aws, sqs: config.sqs });
    const urls = new QueueUrls(client);
    const queueUrl = await urls.urlOf(config.sqs.wagerQueueName);
    const deadLetterQueueUrl = await urls.urlOf(config.sqs.wagerDlqName);
    await redrive({ client, queueUrl, deadLetterQueueUrl }, limit, summary);
  } catch (error) {
    const failure = failureOf(error);
    console.error(failure.line);
    process.exitCode = failure.code;
  } finally {
    client?.destroy();
  }
  if (started) {
    console.log(JSON.stringify(summary));
  }
}

if (import.meta.main) {
  await main();
}
