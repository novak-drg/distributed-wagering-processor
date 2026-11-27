import { describe, expect, it } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const SRC = import.meta.dir;

interface Layer {
  name: string;
  dir: string;
  /** Directories this layer may import from (relative imports only). */
  allowedDirs: string[];
  /** Single files this layer may import from. */
  allowedFiles: string[];
  /** External packages this layer may import; an entry ending in `/` or `:` matches by prefix. */
  allowedPackages: string[];
  /** Packages that only the layer's spec files may import, besides the test runner. */
  specPackages?: string[];
  /** Single files that only the layer's spec files may import. */
  specFiles?: string[];
  /** A file that must exist in the layer, so a moved or emptied layer cannot pass unnoticed. */
  anchor: string;
}

/** Domain layers and `shared` stay free of frameworks: only decimal.js. */
const PURE_PACKAGES = ['decimal.js'];

/** Spec files may always import the test runner. */
const TEST_PACKAGE = 'bun:test';

/**
 * What the spec files of an instrumented layer use to record spans: the tracing registration of
 * the application and the SDK's in-memory exporter. The code itself uses the API only.
 */
const TRACING_SPEC_FILES = [join(SRC, 'observability', 'tracing', 'tracing-sdk.ts')];
const TRACING_SPEC_PACKAGES = ['@opentelemetry/sdk-trace'];

/** The ORM records that `src/database/mikro-orm.config.ts` registers. */
const ORM_RECORD_FILES = [
  join(SRC, 'messaging', 'infrastructure', 'persistence', 'inbox-message.record.ts'),
  join(SRC, 'messaging', 'infrastructure', 'persistence', 'outbox-message.record.ts'),
  join(SRC, 'wagering', 'infrastructure', 'persistence', 'wager-transaction.record.ts'),
  join(SRC, 'wallet', 'infrastructure', 'persistence', 'system-ledger-entry.record.ts'),
  join(SRC, 'wallet', 'infrastructure', 'persistence', 'wallet.record.ts'),
  join(SRC, 'wallet', 'infrastructure', 'persistence', 'wallet-ledger-entry.record.ts'),
];

/** A persistence folder: its own files, its area's domain, shared and database; no other area. */
function persistenceLayer(area: string, anchorFile: string): Layer {
  const dir = join(SRC, area, 'infrastructure', 'persistence');
  return {
    name: `${area}/infrastructure/persistence`,
    dir,
    allowedDirs: [dir, join(SRC, area, 'domain'), join(SRC, 'shared'), join(SRC, 'database')],
    allowedFiles: [],
    allowedPackages: ['@mikro-orm/', '@nestjs/common'],
    anchor: join(dir, anchorFile),
  };
}

/**
 * An area's endpoints: the domain and application of both areas, the common HTTP layer and logging.
 * Never persistence or the database: the area module binds implementations to the ports.
 */
function areaHttpLayer(area: string, anchorFile: string): Layer {
  const dir = join(SRC, area, 'http');
  return {
    name: `${area}/http`,
    dir,
    allowedDirs: [
      dir,
      join(SRC, 'shared'),
      join(SRC, 'wallet', 'domain'),
      join(SRC, 'wallet', 'application'),
      join(SRC, 'wagering', 'domain'),
      join(SRC, 'wagering', 'application'),
      join(SRC, 'http'),
      join(SRC, 'observability', 'logging'),
    ],
    allowedFiles: [],
    allowedPackages: ['@nestjs/', 'zod'],
    anchor: join(dir, anchorFile),
  };
}

const LAYERS: Layer[] = [
  {
    name: 'shared',
    dir: join(SRC, 'shared'),
    allowedDirs: [join(SRC, 'shared')],
    allowedFiles: [],
    allowedPackages: PURE_PACKAGES,
    anchor: join(SRC, 'shared', 'money.ts'),
  },
  {
    name: 'wallet/domain',
    dir: join(SRC, 'wallet', 'domain'),
    allowedDirs: [join(SRC, 'shared'), join(SRC, 'wallet', 'domain')],
    allowedFiles: [],
    allowedPackages: PURE_PACKAGES,
    anchor: join(SRC, 'wallet', 'domain', 'wallet.ts'),
  },
  {
    name: 'wagering/domain',
    dir: join(SRC, 'wagering', 'domain'),
    allowedDirs: [join(SRC, 'shared'), join(SRC, 'wagering', 'domain')],
    // A transaction knows its ledger direction and the house account on the other side.
    allowedFiles: [
      join(SRC, 'wallet', 'domain', 'ledger-direction.ts'),
      join(SRC, 'wallet', 'domain', 'system-account.ts'),
    ],
    allowedPackages: PURE_PACKAGES,
    anchor: join(SRC, 'wagering', 'domain', 'wager-transaction.ts'),
  },
  {
    name: 'messaging/domain',
    dir: join(SRC, 'messaging', 'domain'),
    allowedDirs: [join(SRC, 'shared'), join(SRC, 'messaging', 'domain')],
    allowedFiles: [],
    allowedPackages: PURE_PACKAGES,
    anchor: join(SRC, 'messaging', 'domain', 'outbox-message.ts'),
  },
  persistenceLayer('wallet', 'mikro-orm-wallet.repository.ts'),
  persistenceLayer('wagering', 'mikro-orm-wager-transaction.repository.ts'),
  persistenceLayer('messaging', 'mikro-orm-outbox.repository.ts'),
  {
    name: 'database',
    dir: join(SRC, 'database'),
    allowedDirs: [
      join(SRC, 'database'),
      join(SRC, 'shared'),
      join(SRC, 'config'),
      join(SRC, 'observability', 'logging'),
    ],
    // The ORM config registers every record, so it is the one place that may name them.
    allowedFiles: ORM_RECORD_FILES,
    // pg is the driver under MikroORM: its pool takes the client class the database code gives it.
    // The tracing API only, never the SDK: the spans of the transactions and their statements.
    allowedPackages: ['@mikro-orm/', '@nestjs/', 'node:', 'pg', '@opentelemetry/api'],
    specPackages: TRACING_SPEC_PACKAGES,
    specFiles: TRACING_SPEC_FILES,
    anchor: join(SRC, 'database', 'mikro-orm.config.ts'),
  },
  {
    name: 'platform',
    dir: join(SRC, 'platform'),
    // Logging for the LOGGER token the module aliases; uuid.ts for the id generator's spec.
    allowedDirs: [
      join(SRC, 'platform'),
      join(SRC, 'shared'),
      join(SRC, 'observability', 'logging'),
    ],
    allowedFiles: [join(SRC, 'database', 'uuid.ts')],
    allowedPackages: ['@nestjs/common'],
    // The module's spec resolves its providers in a Nest testing container.
    specPackages: ['@nestjs/testing'],
    anchor: join(SRC, 'platform', 'uuid-v7-id-generator.ts'),
  },
  {
    name: 'observability/metrics',
    dir: join(SRC, 'observability', 'metrics'),
    // The scrape reads the counters of platform and the gauges of the queues and the database: no
    // domain, no use case, no persistence of an area.
    allowedDirs: [
      join(SRC, 'observability', 'metrics'),
      join(SRC, 'shared'),
      join(SRC, 'platform'),
      join(SRC, 'config'),
      join(SRC, 'messaging', 'sqs'),
    ],
    // The endpoint skips authentication like the health checks.
    allowedFiles: [join(SRC, 'http', 'auth', 'public.decorator.ts')],
    // pg for the gauges' own pool, apart from the ORM's.
    allowedPackages: ['@nestjs/common', '@aws-sdk/client-sqs', 'pg'],
    // The module's spec resolves its providers in a Nest testing container.
    specPackages: ['@nestjs/testing'],
    anchor: join(SRC, 'observability', 'metrics', 'metrics-scrape.ts'),
  },
  {
    name: 'wagering/application',
    dir: join(SRC, 'wagering', 'application'),
    allowedDirs: [
      join(SRC, 'wagering', 'application'),
      join(SRC, 'shared'),
      join(SRC, 'wagering', 'domain'),
      join(SRC, 'wallet', 'domain'),
      join(SRC, 'messaging', 'domain'),
    ],
    allowedFiles: [],
    // The payload hash is SHA-256.
    allowedPackages: ['node:crypto'],
    anchor: join(SRC, 'wagering', 'application', 'apply-wager-transaction.use-case.ts'),
  },
  {
    name: 'wallet/application',
    dir: join(SRC, 'wallet', 'application'),
    allowedDirs: [
      join(SRC, 'wallet', 'application'),
      join(SRC, 'shared'),
      join(SRC, 'wallet', 'domain'),
      join(SRC, 'wagering', 'domain'),
      join(SRC, 'messaging', 'domain'),
    ],
    // The OPENING transaction carries a payload hash like any other.
    allowedFiles: [join(SRC, 'wagering', 'application', 'payload-hash.ts')],
    allowedPackages: [],
    anchor: join(SRC, 'wallet', 'application', 'open-wallet.use-case.ts'),
  },
  {
    name: 'messaging/application',
    dir: join(SRC, 'messaging', 'application'),
    allowedDirs: [
      join(SRC, 'messaging', 'application'),
      join(SRC, 'shared'),
      join(SRC, 'messaging', 'domain'),
    ],
    allowedFiles: [],
    // Framework-free: the queue and the broker are reached through ports.
    allowedPackages: [],
    anchor: join(SRC, 'messaging', 'application', 'queue-message.ts'),
  },
  {
    name: 'messaging/sqs',
    dir: join(SRC, 'messaging', 'sqs'),
    // The SQS adapters of the messaging ports; logging for the correlation context of a message.
    allowedDirs: [
      join(SRC, 'messaging', 'sqs'),
      join(SRC, 'shared'),
      join(SRC, 'config'),
      join(SRC, 'observability', 'logging'),
      join(SRC, 'messaging', 'application'),
      join(SRC, 'messaging', 'domain'),
    ],
    allowedFiles: [],
    // The tracing API only, never the SDK: the spans of the queue calls and of each message.
    allowedPackages: ['@aws-sdk/client-sqs', '@nestjs/', 'node:', '@opentelemetry/api'],
    specPackages: TRACING_SPEC_PACKAGES,
    specFiles: TRACING_SPEC_FILES,
    anchor: join(SRC, 'messaging', 'sqs', 'sqs-queue-consumer.ts'),
  },
  {
    name: 'wagering/messaging',
    dir: join(SRC, 'wagering', 'messaging'),
    allowedDirs: [
      join(SRC, 'wagering', 'messaging'),
      join(SRC, 'shared'),
      join(SRC, 'wagering', 'domain'),
      join(SRC, 'wagering', 'application'),
      join(SRC, 'messaging', 'application'),
    ],
    // A queue message is validated by the rules of the HTTP body: these two files, no other HTTP.
    allowedFiles: [
      join(SRC, 'http', 'validation.ts'),
      join(SRC, 'wagering', 'http', 'wager-transaction.schemas.ts'),
    ],
    allowedPackages: ['zod'],
    anchor: join(SRC, 'wagering', 'messaging', 'wager-transaction-message.handler.ts'),
  },
  {
    name: 'http',
    dir: join(SRC, 'http'),
    // The module reads the configuration to choose the authenticator.
    allowedDirs: [
      join(SRC, 'http'),
      join(SRC, 'shared'),
      join(SRC, 'config'),
      join(SRC, 'observability', 'logging'),
    ],
    // What PostgreSQL can store and the id format decide what input can exist; the authenticator
    // refuses the provider id the wagering domain reserves for itself.
    allowedFiles: [
      join(SRC, 'database', 'storable-text.ts'),
      join(SRC, 'database', 'uuid.ts'),
      join(SRC, 'wagering', 'domain', 'wager-transaction.ts'),
    ],
    // jose verifies the identity provider's access tokens.
    allowedPackages: ['@nestjs/', 'zod', 'node:', 'jose'],
    anchor: join(SRC, 'http', 'exception.filter.ts'),
  },
  areaHttpLayer('wallet', 'wallets.controller.ts'),
  areaHttpLayer('wagering', 'wager-transactions.controller.ts'),
];

// Every way a module can be named: `import ... from`, `export ... from` (the clause may span
// lines), side-effect `import 'x'`, dynamic `import('x')` and `require('x')`. These patterns also
// see type-only imports, which Bun's scanner drops; the scanner sees the forms they miss.
const SPECIFIER_PATTERNS = [
  /\b(?:import|export)\s+[\w\s{},*]+?\bfrom\s*['"]([^'"]+)['"]/g,
  /\bimport\s*['"]([^'"]+)['"]/g,
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
];

const scanner = new Bun.Transpiler({ loader: 'ts' });

/** The union of the patterns above and Bun's own import scanner. A scanner error fails the test. */
function extractSpecifiers(source: string): string[] {
  const specifiers = new Set<string>();
  for (const pattern of SPECIFIER_PATTERNS) {
    for (const match of source.matchAll(pattern)) {
      const specifier = match[1];
      if (specifier !== undefined) {
        specifiers.add(specifier);
      }
    }
  }
  for (const { path } of scanner.scanImports(source)) {
    specifiers.add(path);
  }
  return [...specifiers];
}

function isInside(dir: string, target: string): boolean {
  const path = relative(dir, target);
  return !isAbsolute(path) && path.split(sep)[0] !== '..';
}

function matchesPackage(entry: string, specifier: string): boolean {
  const isPrefix = entry.endsWith('/') || entry.endsWith(':');
  return isPrefix ? specifier.startsWith(entry) : specifier === entry;
}

/** Returns one message per broken rule in a single file; empty when the file is clean. */
function findViolations(layer: Layer, file: string, source: string): string[] {
  const shown = relative(SRC, file).split(sep).join('/');
  const violations: string[] = [];
  const isSpec = file.endsWith('.spec.ts');

  for (const specifier of extractSpecifiers(source)) {
    if (specifier.startsWith('.')) {
      const target = resolve(dirname(file), specifier);
      const allowed =
        layer.allowedDirs.some((dir) => isInside(dir, target)) ||
        layer.allowedFiles.includes(target) ||
        (isSpec && (layer.specFiles ?? []).includes(target));
      if (!allowed) {
        violations.push(`${shown}: "${specifier}" is outside what ${layer.name} may import`);
      }
    } else {
      const allowed =
        layer.allowedPackages.some((entry) => matchesPackage(entry, specifier)) ||
        (isSpec && specifier === TEST_PACKAGE) ||
        (isSpec && (layer.specPackages ?? []).some((entry) => matchesPackage(entry, specifier)));
      if (!allowed) {
        violations.push(`${shown}: "${specifier}" is not allowed in ${layer.name}`);
      }
    }
  }
  return violations;
}

const ORM_CONFIG = join(SRC, 'database', 'mikro-orm.config.ts');

/** ORM records stay inside `<area>/infrastructure/persistence/`; only the ORM config names them. */
function findRecordImportViolations(file: string, source: string): string[] {
  const parts = relative(SRC, file).split(sep);
  const inPersistence =
    parts.length > 3 && parts[1] === 'infrastructure' && parts[2] === 'persistence';
  if (inPersistence || file === ORM_CONFIG) {
    return [];
  }
  return extractSpecifiers(source)
    .filter((specifier) => specifier.startsWith('.') && /\.record(?:\.[jt]s)?$/.test(specifier))
    .map(
      (specifier) => `${parts.join('/')}: "${specifier}" imports an ORM record outside persistence`,
    );
}

function scan(layer: Layer): string[] {
  return [...new Bun.Glob('**/*.ts').scanSync({ cwd: layer.dir, absolute: true })].sort();
}

describe('extractSpecifiers', () => {
  it('finds a forbidden package import', () => {
    expect(extractSpecifiers(`import { Injectable } from '@nestjs/common';`)).toEqual([
      '@nestjs/common',
    ]);
  });

  it('finds a multi-line import', () => {
    const source = `import {
  Entity,
  PrimaryKey,
} from '@mikro-orm/core';`;

    expect(extractSpecifiers(source)).toEqual(['@mikro-orm/core']);
  });

  it('finds type-only, default, namespace and mixed imports', () => {
    const source = [
      `import type { A } from './a.ts';`,
      `import b from './b.ts';`,
      `import * as c from '../c.ts';`,
      `import d, { e } from 'decimal.js';`,
    ].join('\n');

    expect(extractSpecifiers(source)).toEqual(['./a.ts', './b.ts', '../c.ts', 'decimal.js']);
  });

  it('finds export ... from, including star and multi-line re-exports', () => {
    const source = [
      `export { x } from './x.ts';`,
      `export * from "../y.ts";`,
      `export {\n  z,\n} from 'zod';`,
    ].join('\n');

    expect(extractSpecifiers(source)).toEqual(['./x.ts', '../y.ts', 'zod']);
  });

  it('finds side-effect, dynamic and require forms', () => {
    const source = [
      `import 'reflect-metadata';`,
      `const mod = await import('node:fs');`,
      `const pino = require('pino');`,
    ].join('\n');

    expect(extractSpecifiers(source)).toEqual(['reflect-metadata', 'node:fs', 'pino']);
  });

  it('finds a binding that starts with $', () => {
    expect(extractSpecifiers(`import { $x } from '@nestjs/common';`)).toEqual(['@nestjs/common']);
  });

  it('finds an import with a comment inside the clause', () => {
    const source = [
      `import { a, /* note */ b } from 'zod';`,
      `import {
  c, // note
  d,
} from 'pino';`,
    ].join('\n');

    expect(extractSpecifiers(source).sort()).toEqual(['pino', 'zod']);
  });

  it('finds a dynamic import written with a template literal', () => {
    expect(extractSpecifiers('const mod = await import(`node:fs`);')).toEqual(['node:fs']);
  });

  it('finds a dynamic import with an options argument', () => {
    const source = `const mod = await import('pino', { with: {} });`;

    expect(extractSpecifiers(source)).toEqual(['pino']);
  });

  it('finds type-only imports, which the scanner drops', () => {
    const source = [
      `import type { A } from '@nestjs/common';`,
      `import { type B } from 'zod';`,
      `export type { C } from '@mikro-orm/core';`,
    ].join('\n');

    expect(extractSpecifiers(source).sort()).toEqual(['@mikro-orm/core', '@nestjs/common', 'zod']);
  });

  it('ignores code that is not a module reference', () => {
    const source = `export const value = 1;\nexport function f() { return 'from'; }`;

    expect(extractSpecifiers(source)).toEqual([]);
  });
});

describe('findViolations', () => {
  const shared = LAYERS[0] as Layer;
  const wagering = LAYERS[2] as Layer;
  const sharedFile = join(SRC, 'shared', 'x.ts');
  const wageringFile = join(SRC, 'wagering', 'domain', 'x.ts');

  it('accepts decimal.js and relative imports inside the allowed places', () => {
    const source = `import { Decimal } from 'decimal.js';\nimport { a } from './a.ts';`;

    expect(findViolations(shared, sharedFile, source)).toEqual([]);
  });

  it('rejects framework packages and node built-ins', () => {
    const source = [
      `import { Injectable } from '@nestjs/common';`,
      `import { createHash } from 'node:crypto';`,
      `import { z } from 'zod';`,
    ].join('\n');

    expect(findViolations(shared, sharedFile, source)).toHaveLength(3);
  });

  it('allows bun:test only in spec files', () => {
    const source = `import { it } from 'bun:test';`;

    expect(findViolations(shared, join(SRC, 'shared', 'x.spec.ts'), source)).toEqual([]);
    expect(findViolations(shared, sharedFile, source)).toHaveLength(1);
  });

  it('rejects a dependency that points the wrong way', () => {
    const source = `import { Wallet } from '../../wallet/domain/wallet.ts';`;

    expect(findViolations(wagering, wageringFile, source)).toHaveLength(1);
    expect(
      findViolations(shared, sharedFile, `import { a } from '../wagering/domain/a.ts';`),
    ).toHaveLength(1);
  });

  it('lets wagering import exactly wallet ledger-direction and system-account', () => {
    const source = [
      `import { LedgerDirection } from '../../wallet/domain/ledger-direction.ts';`,
      `import { SystemAccount } from '../../wallet/domain/system-account.ts';`,
    ].join('\n');

    expect(findViolations(wagering, wageringFile, source)).toEqual([]);
    expect(
      findViolations(
        wagering,
        wageringFile,
        `import { SystemLedgerEntry } from '../../wallet/domain/system-ledger-entry.ts';`,
      ),
    ).toHaveLength(1);
  });

  it('reports every violation, not just the first', () => {
    const source = `import 'pino';\nimport { a } from '../../wallet/domain/wallet.ts';`;

    expect(findViolations(wagering, wageringFile, source)).toHaveLength(2);
  });

  it('keeps the domain layers and shared limited to decimal.js', () => {
    for (const layer of LAYERS.slice(0, 4)) {
      expect(layer.allowedPackages).toEqual(['decimal.js']);
    }
  });

  it('matches package entries exactly, or by prefix when they end in / or :', () => {
    expect(matchesPackage('@nestjs/common', '@nestjs/common')).toBe(true);
    expect(matchesPackage('@nestjs/common', '@nestjs/core')).toBe(false);
    expect(matchesPackage('@nestjs/common', '@nestjs/common/extra')).toBe(false);
    expect(matchesPackage('@mikro-orm/', '@mikro-orm/core')).toBe(true);
    expect(matchesPackage('node:', 'node:fs')).toBe(true);
    expect(matchesPackage('node:', 'fs')).toBe(false);
  });
});

describe('findViolations for persistence and database', () => {
  const layer = (name: string): Layer => {
    const found = LAYERS.find((candidate) => candidate.name === name);
    if (found === undefined) {
      throw new Error(`unknown layer ${name}`);
    }
    return found;
  };
  const wallet = layer('wallet/infrastructure/persistence');
  const walletDir = join(SRC, 'wallet', 'infrastructure', 'persistence');
  const walletFile = join(walletDir, 'x.ts');
  const database = layer('database');
  const databaseFile = join(SRC, 'database', 'x.ts');

  it('lets persistence import the ORM, its own domain, shared and database', () => {
    const source = [
      `import { Entity } from '@mikro-orm/core';`,
      `import { Injectable } from '@nestjs/common';`,
      `import { Wallet } from '../../domain/wallet.ts';`,
      `import { Money } from '../../../shared/money.ts';`,
      `import { toDecimal } from '../../../database/money-columns.ts';`,
      `import { WalletRecord } from './wallet.record.ts';`,
    ].join('\n');

    expect(findViolations(wallet, walletFile, source)).toEqual([]);
  });

  it('rejects other packages in persistence', () => {
    const source = `import pino from 'pino';\nimport { existsSync, readFileSync } from 'node:fs';`;

    expect(findViolations(wallet, walletFile, source)).toHaveLength(2);
  });

  it('allows bun:test only in persistence spec files', () => {
    const source = `import { it } from 'bun:test';`;

    expect(findViolations(wallet, join(walletDir, 'x.spec.ts'), source)).toEqual([]);
    expect(findViolations(wallet, walletFile, source)).toHaveLength(1);
  });

  it('rejects persistence importing another area infrastructure', () => {
    const source = `import { R } from '../../../wagering/infrastructure/persistence/wager-transaction.record.ts';`;

    expect(findViolations(wallet, walletFile, source)).toHaveLength(1);
  });

  it('rejects persistence importing another area domain', () => {
    const source = `import { W } from '../../../wagering/domain/wager-transaction.ts';`;

    expect(findViolations(wallet, walletFile, source)).toHaveLength(1);
  });

  it('rejects database importing a domain', () => {
    const source = `import { Wallet } from '../wallet/domain/wallet.ts';`;

    expect(findViolations(database, databaseFile, source)).toHaveLength(1);
  });

  it('lets database import the ORM, pg, the tracing API, node built-ins, config, logging and the registered records', () => {
    const source = [
      `import { MikroORM } from '@mikro-orm/postgresql';`,
      `import { Client } from 'pg';`,
      `import { trace } from '@opentelemetry/api';`,
      `import { Module } from '@nestjs/common';`,
      `import { fileURLToPath } from 'node:url';`,
      `import { env } from '../config/env.schema.ts';`,
      `import { logger } from '../observability/logging/logger.ts';`,
      `import { WalletRecord } from '../wallet/infrastructure/persistence/wallet.record.ts';`,
      `import { SystemLedgerEntryRecord } from '../wallet/infrastructure/persistence/system-ledger-entry.record.ts';`,
    ].join('\n');

    expect(findViolations(database, databaseFile, source)).toEqual([]);
  });

  it('rejects database importing an unregistered persistence file or another package', () => {
    const source = [
      `import { m } from '../wallet/infrastructure/persistence/wallet.mapper.ts';`,
      `import pino from 'pino';`,
      `import { TracerProvider } from '@opentelemetry/sdk-trace';`,
    ].join('\n');

    expect(findViolations(database, databaseFile, source)).toHaveLength(3);
  });

  it('lets only the spec files of database and messaging/sqs record spans with the SDK', () => {
    const source = [
      `import { registerTracing } from '../observability/tracing/tracing-sdk.ts';`,
      `import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';`,
    ].join('\n');
    const sqs = LAYERS.find((candidate) => candidate.name === 'messaging/sqs') as Layer;
    const sqsSource = source.replace('../observability', '../../observability');

    expect(findViolations(database, join(SRC, 'database', 'x.spec.ts'), source)).toEqual([]);
    expect(findViolations(database, databaseFile, source)).toHaveLength(2);
    expect(findViolations(sqs, join(SRC, 'messaging', 'sqs', 'x.spec.ts'), sqsSource)).toEqual([]);
    expect(findViolations(sqs, join(SRC, 'messaging', 'sqs', 'x.ts'), sqsSource)).toHaveLength(2);
    expect(findViolations(wallet, join(walletDir, 'x.spec.ts'), source)).toHaveLength(2);
  });

  it('catches a violation added to the text of a real persistence file', () => {
    const real = join(walletDir, 'wallet.mapper.ts');
    const original = readFileSync(real, 'utf8');
    const tampered = `${original}\nimport x from '../../../messaging/domain/outbox-message.ts';`;

    expect(findViolations(wallet, real, original)).toEqual([]);
    expect(findViolations(wallet, real, tampered)).toHaveLength(1);
  });
});

describe('findViolations for platform', () => {
  const platform = LAYERS.find((candidate) => candidate.name === 'platform') as Layer;
  const platformFile = join(SRC, 'platform', 'x.ts');

  it('lets platform import shared, logging, the uuid check and @nestjs/common', () => {
    const source = [
      `import { Global, Module } from '@nestjs/common';`,
      `import type { Clock } from '../shared/clock.ts';`,
      `import { LOGGER } from '../observability/logging/logger.ts';`,
      `import { isUuid } from '../database/uuid.ts';`,
      `import { SystemClock } from './system-clock.ts';`,
    ].join('\n');

    expect(findViolations(platform, platformFile, source)).toEqual([]);
  });

  it('rejects other packages and the rest of database', () => {
    const source = [
      `import { NestFactory } from '@nestjs/core';`,
      `import { MikroORM } from '@mikro-orm/postgresql';`,
      `import { randomUUID } from 'node:crypto';`,
      `import { DatabaseModule } from '../database/database.module.ts';`,
      `import { Wallet } from '../wallet/domain/wallet.ts';`,
    ].join('\n');

    expect(findViolations(platform, platformFile, source)).toHaveLength(5);
  });

  it('lets only platform spec files import @nestjs/testing', () => {
    const source = `import { Test } from '@nestjs/testing';`;

    expect(findViolations(platform, join(SRC, 'platform', 'x.spec.ts'), source)).toEqual([]);
    expect(findViolations(platform, platformFile, source)).toHaveLength(1);
  });
});

describe('findViolations for observability/metrics', () => {
  const metrics = LAYERS.find((candidate) => candidate.name === 'observability/metrics') as Layer;
  const metricsFile = join(SRC, 'observability', 'metrics', 'x.ts');

  it('lets metrics import shared, platform, config, the SQS adapters, Public, Nest, the SDK and pg', () => {
    const source = [
      `import { Module } from '@nestjs/common';`,
      `import { GetQueueAttributesCommand } from '@aws-sdk/client-sqs';`,
      `import { Pool } from 'pg';`,
      `import { safeErrorFields } from '../../shared/error-fields.ts';`,
      `import { PrometheusMetrics } from '../../platform/prometheus-metrics.ts';`,
      `import { APP_CONFIG } from '../../config/config.module.ts';`,
      `import { QueueUrls } from '../../messaging/sqs/queue-urls.ts';`,
      `import { Public } from '../../http/auth/public.decorator.ts';`,
      `import { GAUGES } from './gauges.ts';`,
    ].join('\n');

    expect(findViolations(metrics, metricsFile, source)).toEqual([]);
  });

  it('keeps metrics away from the domains, the use cases, persistence and the rest of http', () => {
    const source = [
      `import { Wallet } from '../../wallet/domain/wallet.ts';`,
      `import { WagerTransaction } from '../../wagering/domain/wager-transaction.ts';`,
      `import { X } from '../../wagering/application/apply-wager-transaction.use-case.ts';`,
      `import { Y } from '../../wallet/application/open-wallet.use-case.ts';`,
      `import { OutboxMessage } from '../../messaging/domain/outbox-message.ts';`,
      `import { R } from '../../messaging/infrastructure/persistence/mikro-orm-outbox.repository.ts';`,
      `import { errorBody } from '../../http/error-body.ts';`,
      `import { MikroORM } from '@mikro-orm/postgresql';`,
    ].join('\n');

    expect(findViolations(metrics, metricsFile, source)).toHaveLength(8);
  });

  it('lets only metrics spec files import @nestjs/testing', () => {
    const source = `import { Test } from '@nestjs/testing';`;

    expect(
      findViolations(metrics, join(SRC, 'observability', 'metrics', 'x.spec.ts'), source),
    ).toEqual([]);
    expect(findViolations(metrics, metricsFile, source)).toHaveLength(1);
  });
});

describe('findViolations for application and http', () => {
  const layer = (name: string): Layer => {
    const found = LAYERS.find((candidate) => candidate.name === name);
    if (found === undefined) {
      throw new Error(`unknown layer ${name}`);
    }
    return found;
  };
  const wageringApplicationFile = join(SRC, 'wagering', 'application', 'x.ts');
  const walletApplicationFile = join(SRC, 'wallet', 'application', 'x.ts');
  const httpFile = join(SRC, 'http', 'x.ts');
  const walletHttpFile = join(SRC, 'wallet', 'http', 'x.ts');
  const wageringHttpFile = join(SRC, 'wagering', 'http', 'x.ts');

  it('lets wagering/application import the domains, shared and node:crypto only', () => {
    const allowed = [
      `import { createHash } from 'node:crypto';`,
      `import { Money } from '../../shared/money.ts';`,
      `import { Wallet } from '../../wallet/domain/wallet.ts';`,
      `import { OutboxMessage } from '../../messaging/domain/outbox-message.ts';`,
      `import { WagerTransaction } from '../domain/wager-transaction.ts';`,
      `import { computePayloadHash } from './payload-hash.ts';`,
    ].join('\n');
    const forbidden = [
      `import { Injectable } from '@nestjs/common';`,
      `import { MikroORM } from '@mikro-orm/postgresql';`,
      `import { isUuid } from '../../database/uuid.ts';`,
      `import { R } from '../infrastructure/persistence/mikro-orm-wager-transaction.repository.ts';`,
      `import { errorBody } from '../../http/error-body.ts';`,
    ].join('\n');

    expect(findViolations(layer('wagering/application'), wageringApplicationFile, allowed)).toEqual(
      [],
    );
    expect(
      findViolations(layer('wagering/application'), wageringApplicationFile, forbidden),
    ).toHaveLength(5);
  });

  it('lets wallet/application import exactly the payload hash of wagering/application', () => {
    const allowed = [
      `import { computePayloadHash } from '../../wagering/application/payload-hash.ts';`,
      `import { WagerTransaction } from '../../wagering/domain/wager-transaction.ts';`,
      `import { Wallet } from '../domain/wallet.ts';`,
    ].join('\n');
    const forbidden = [
      `import { X } from '../../wagering/application/apply-wager-transaction.use-case.ts';`,
      `import { createHash } from 'node:crypto';`,
      `import { R } from '../infrastructure/persistence/mikro-orm-wallet.repository.ts';`,
    ].join('\n');

    expect(findViolations(layer('wallet/application'), walletApplicationFile, allowed)).toEqual([]);
    expect(
      findViolations(layer('wallet/application'), walletApplicationFile, forbidden),
    ).toHaveLength(3);
  });

  it('lets messaging/application import itself, shared and messaging/domain, and no package', () => {
    const messagingApplicationFile = join(SRC, 'messaging', 'application', 'x.ts');
    const allowed = [
      `import type { QueueMessage } from './queue-message.ts';`,
      `import type { OutboxMessage } from '../domain/outbox-message.ts';`,
      `import type { Clock } from '../../shared/clock.ts';`,
    ].join('\n');
    const forbidden = [
      `import { SQSClient } from '@aws-sdk/client-sqs';`,
      `import { Injectable } from '@nestjs/common';`,
      `import { randomUUID } from 'node:crypto';`,
      `import { QueueUrls } from '../sqs/queue-urls.ts';`,
      `import { R } from '../infrastructure/persistence/mikro-orm-outbox.repository.ts';`,
      `import { LOGGER } from '../../observability/logging/logger.ts';`,
      `import { WagerTransaction } from '../../wagering/domain/wager-transaction.ts';`,
    ].join('\n');

    expect(
      findViolations(layer('messaging/application'), messagingApplicationFile, allowed),
    ).toEqual([]);
    expect(
      findViolations(layer('messaging/application'), messagingApplicationFile, forbidden),
    ).toHaveLength(7);
  });

  it('lets messaging/sqs import the SQS SDK, the tracing API, Nest, node, config, logging and messaging', () => {
    const messagingSqsFile = join(SRC, 'messaging', 'sqs', 'x.ts');
    const allowed = [
      `import { SQSClient } from '@aws-sdk/client-sqs';`,
      `import { trace } from '@opentelemetry/api';`,
      `import { Global, Module } from '@nestjs/common';`,
      `import { randomUUID } from 'node:crypto';`,
      `import { APP_CONFIG } from '../../config/config.module.ts';`,
      `import { runWithCorrelationId } from '../../observability/logging/request-context.ts';`,
      `import type { QueueMessage } from '../application/queue-message.ts';`,
      `import type { OutboxMessage } from '../domain/outbox-message.ts';`,
      `import { safeErrorFields } from '../../shared/error-fields.ts';`,
      `import { QueueUrls } from './queue-urls.ts';`,
    ].join('\n');
    const forbidden = [
      `import { TRANSACTION_RUNNER } from '../../database/database.module.ts';`,
      `import { R } from '../infrastructure/persistence/mikro-orm-outbox.repository.ts';`,
      `import { WagerTransaction } from '../../wagering/domain/wager-transaction.ts';`,
      `import { PollingLoop } from '../../platform/polling-loop.ts';`,
      `import { HealthService } from '../../observability/health/health.service.ts';`,
      `import { z } from 'zod';`,
      `import pino from 'pino';`,
      `import { BatchSpanProcessor } from '@opentelemetry/sdk-trace';`,
    ].join('\n');

    expect(findViolations(layer('messaging/sqs'), messagingSqsFile, allowed)).toEqual([]);
    expect(findViolations(layer('messaging/sqs'), messagingSqsFile, forbidden)).toHaveLength(8);
  });

  it('keeps OpenTelemetry out of the domains, the applications, shared and the other layers', () => {
    const source = [
      `import { trace } from '@opentelemetry/api';`,
      `import { TracerProvider } from '@opentelemetry/sdk-trace';`,
    ].join('\n');
    const withoutTracing = LAYERS.filter(
      (candidate) => candidate.name !== 'database' && candidate.name !== 'messaging/sqs',
    );

    expect(withoutTracing.map((candidate) => candidate.name)).toContain('wagering/application');
    for (const candidate of withoutTracing) {
      expect(findViolations(candidate, join(candidate.dir, 'x.ts'), source)).toHaveLength(2);
    }
  });

  it('lets wagering/messaging import its application, messaging ports and two HTTP files', () => {
    const wageringMessagingFile = join(SRC, 'wagering', 'messaging', 'x.ts');
    const allowed = [
      `import { z } from 'zod';`,
      `import { validate } from '../../http/validation.ts';`,
      `import { toSubmitWagerTransactionBody } from '../http/wager-transaction.schemas.ts';`,
      `import type { QueueMessage } from '../../messaging/application/queue-message.ts';`,
      `import type { ApplyWagerTransaction } from '../application/apply-wager-transaction.contract.ts';`,
      `import { FailureCode } from '../domain/failure-code.ts';`,
      `import { safeErrorFields } from '../../shared/error-fields.ts';`,
      `import { dispositionForError } from './message-disposition.ts';`,
    ].join('\n');
    const forbidden = [
      `import { errorBody } from '../../http/error-body.ts';`,
      `import { presentTransaction } from '../http/wager-transaction.presenter.ts';`,
      `import { SqsQueueConsumer } from '../../messaging/sqs/sqs-queue-consumer.ts';`,
      `import { OutboxMessage } from '../../messaging/domain/outbox-message.ts';`,
      `import { R } from '../infrastructure/persistence/mikro-orm-wager-transaction.repository.ts';`,
      `import { LOGGER } from '../../observability/logging/logger.ts';`,
      `import { Injectable } from '@nestjs/common';`,
      `import { SQSClient } from '@aws-sdk/client-sqs';`,
    ].join('\n');

    expect(findViolations(layer('wagering/messaging'), wageringMessagingFile, allowed)).toEqual([]);
    expect(
      findViolations(layer('wagering/messaging'), wageringMessagingFile, forbidden),
    ).toHaveLength(8);
  });

  it('lets http import shared, config, logging, two database files, one domain file, Nest, zod, jose and node built-ins', () => {
    const allowed = [
      `import { Catch } from '@nestjs/common';`,
      `import { APP_FILTER } from '@nestjs/core';`,
      `import { z } from 'zod';`,
      `import { jwtVerify } from 'jose';`,
      `import type { AddressInfo } from 'node:net';`,
      `import { APP_CONFIG } from '../config/config.module.ts';`,
      `import { isStorableText } from '../database/storable-text.ts';`,
      `import { isUuid } from '../database/uuid.ts';`,
      `import { INTERNAL_PROVIDER_ID } from '../wagering/domain/wager-transaction.ts';`,
      `import { LOGGER } from '../observability/logging/logger.ts';`,
      `import { Money } from '../shared/money.ts';`,
    ].join('\n');
    const forbidden = [
      `import { DatabaseModule } from '../database/database.module.ts';`,
      `import { Wallet } from '../wallet/domain/wallet.ts';`,
      `import { FailureCode } from '../wagering/domain/failure-code.ts';`,
      `import { HealthService } from '../observability/health/health.service.ts';`,
      `import pino from 'pino';`,
      `import { decodeJwt } from 'jose/jwt/decode';`,
    ].join('\n');

    expect(findViolations(layer('http'), httpFile, allowed)).toEqual([]);
    expect(findViolations(layer('http'), httpFile, forbidden)).toHaveLength(6);
  });

  it('keeps jose out of every layer but http', () => {
    const source = `import { jwtVerify } from 'jose';`;
    const others = LAYERS.filter((candidate) => candidate.name !== 'http');

    for (const other of others) {
      expect(findViolations(other, join(other.dir, 'x.ts'), source)).toHaveLength(1);
    }
  });

  it('lets an area http layer import both areas domain and application, http and logging', () => {
    const source = [
      `import { Controller } from '@nestjs/common';`,
      `import { z } from 'zod';`,
      `import { OPEN_WALLET } from '../../wallet/application/wallet.contract.ts';`,
      `import { APPLY_WAGER_TRANSACTION } from '../../wagering/application/apply-wager-transaction.contract.ts';`,
      `import { Wallet } from '../../wallet/domain/wallet.ts';`,
      `import { WagerTransaction } from '../../wagering/domain/wager-transaction.ts';`,
      `import { errorResult } from '../../http/error-body.ts';`,
      `import { getCorrelationId } from '../../observability/logging/request-context.ts';`,
      `import { Money } from '../../shared/money.ts';`,
    ].join('\n');

    expect(findViolations(layer('wallet/http'), walletHttpFile, source)).toEqual([]);
    expect(findViolations(layer('wagering/http'), wageringHttpFile, source)).toEqual([]);
  });

  it('keeps an area http layer away from persistence, the database and the other area http', () => {
    const source = [
      `import { R } from '../infrastructure/persistence/mikro-orm-wallet.repository.ts';`,
      `import { isUuid } from '../../database/uuid.ts';`,
      `import { DatabaseModule } from '../../database/database.module.ts';`,
      `import { X } from '../../wagering/http/wager-transaction.presenter.ts';`,
      `import { createHash } from 'node:crypto';`,
      `import pino from 'pino';`,
    ].join('\n');

    expect(findViolations(layer('wallet/http'), walletHttpFile, source)).toHaveLength(6);
  });
});

describe('findRecordImportViolations', () => {
  const record = `import { WalletRecord } from '../wallet/infrastructure/persistence/wallet.record.ts';`;

  it('catches a record imported from outside persistence', () => {
    expect(findRecordImportViolations(join(SRC, 'app.module.ts'), record)).toHaveLength(1);
    expect(
      findRecordImportViolations(
        join(SRC, 'wallet', 'domain', 'x.ts'),
        `import { R } from '../infrastructure/persistence/wallet.record.ts';`,
      ),
    ).toHaveLength(1);
    expect(
      findRecordImportViolations(
        join(SRC, 'wagering', 'application', 'x.ts'),
        `export { R } from '../../wallet/infrastructure/persistence/wallet.record';`,
      ),
    ).toHaveLength(1);
  });

  it('lets persistence folders and the ORM config import records', () => {
    expect(
      findRecordImportViolations(
        join(SRC, 'wallet', 'infrastructure', 'persistence', 'x.ts'),
        `import { R } from './wallet.record.ts';`,
      ),
    ).toEqual([]);
    expect(findRecordImportViolations(ORM_CONFIG, record)).toEqual([]);
  });

  it('flags other database files and ignores unrelated imports', () => {
    expect(findRecordImportViolations(join(SRC, 'database', 'x.ts'), record)).toHaveLength(1);
    expect(
      findRecordImportViolations(join(SRC, 'app.module.ts'), `import { a } from './recorder.ts';`),
    ).toEqual([]);
  });

  it('catches a record import added to the text of a real file', () => {
    const real = join(SRC, 'app.module.ts');
    const original = readFileSync(real, 'utf8');

    expect(findRecordImportViolations(real, original)).toEqual([]);
    expect(findRecordImportViolations(real, `${original}\n${record}`)).toHaveLength(1);
  });
});

describe('import boundaries', () => {
  it.each(LAYERS.map((layer) => [layer.name, layer] as const))(
    '%s exists, has files and contains its anchor file',
    (_name, layer) => {
      const files = scan(layer);

      expect(files.length).toBeGreaterThan(0);
      expect(files).toContain(layer.anchor);
    },
  );

  it.each(LAYERS.map((layer) => [layer.name, layer] as const))(
    '%s imports only what the architecture allows',
    (_name, layer) => {
      const violations = scan(layer).flatMap((file) =>
        findViolations(layer, file, readFileSync(file, 'utf8')),
      );

      expect(violations).toEqual([]);
    },
  );

  it('keeps every ORM record import inside persistence or the ORM config', () => {
    // This file is skipped: its tests hold import statements as text.
    const files = [...new Bun.Glob('**/*.ts').scanSync({ cwd: SRC, absolute: true })]
      .filter((file) => file !== import.meta.path)
      .sort();
    const violations = files.flatMap((file) =>
      findRecordImportViolations(file, readFileSync(file, 'utf8')),
    );

    expect(files.length).toBeGreaterThan(0);
    expect(violations).toEqual([]);
  });

  it('lists only record files that exist', () => {
    for (const file of ORM_RECORD_FILES) {
      expect(existsSync(file)).toBe(true);
    }
  });
});
