import { GetQueueUrlCommand, type SQSClient } from '@aws-sdk/client-sqs';
import type { MikroORM } from '@mikro-orm/postgresql';
import type { DependencyChecker } from './health.service.ts';

export class PostgresChecker implements DependencyChecker {
  constructor(private readonly orm: MikroORM) {}

  async check(): Promise<void> {
    await this.orm.em.getConnection().execute('select 1');
  }
}

export class SqsChecker implements DependencyChecker {
  constructor(
    private readonly client: SQSClient,
    private readonly queueName: string,
  ) {}

  async check(): Promise<void> {
    await this.client.send(new GetQueueUrlCommand({ QueueName: this.queueName }));
  }
}
