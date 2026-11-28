import { describe, expect, it } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const SRC = import.meta.dir;
/** The command-line tools, beside `src`: they are not part of the application that runs. */
const TOOLS = join(SRC, '..', 'tools');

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
  /** The files of a layer that is not a whole folder; when absent, every file under `dir`. */
  files?: string[];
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

/** Layers that record spans or read the trace context: the others never import OpenTelemetry. */
const INSTRUMENTED_LAYERS = [
  'database',
  'messaging/sqs',
  'observability/logging',
  'observability/tracing',
];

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
    // Logging for the LOGGER token the module aliases.
    allowedDirs: [
      join(SRC, 'platform'),
      join(SRC, 'shared'),
      join(SRC, 'observability', 'logging'),
    ],
    allowedFiles: [],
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
    // The authenticator refuses the provider id the wagering domain reserves for itself.
    allowedFiles: [join(SRC, 'wagering', 'domain', 'wager-transaction.ts')],
    // jose verifies the identity provider's access tokens.
    allowedPackages: ['@nestjs/', 'zod', 'node:', 'jose'],
    anchor: join(SRC, 'http', 'exception.filter.ts'),
  },
  areaHttpLayer('wallet', 'wallets.controller.ts'),
  areaHttpLayer('wagering', 'wager-transactions.controller.ts'),
  {
    name: 'config',
    dir: join(SRC, 'config'),
    allowedDirs: [join(SRC, 'config')],
    allowedFiles: [],
    allowedPackages: ['@nestjs/common', 'zod'],
    anchor: join(SRC, 'config', 'env.schema.ts'),
  },
  {
    name: 'observability/logging',
    dir: join(SRC, 'observability', 'logging'),
    // The logger reads the log settings and the active span's ids through the tracing API.
    allowedDirs: [join(SRC, 'observability', 'logging'), join(SRC, 'shared'), join(SRC, 'config')],
    allowedFiles: [],
    allowedPackages: ['@opentelemetry/api', '@nestjs/common', 'node:', 'pino'],
    specPackages: [...TRACING_SPEC_PACKAGES, '@nestjs/core'],
    specFiles: TRACING_SPEC_FILES,
    anchor: join(SRC, 'observability', 'logging', 'logger.ts'),
  },
  {
    name: 'observability/tracing',
    dir: join(SRC, 'observability', 'tracing'),
    // The one place that may use the whole OpenTelemetry SDK.
    allowedDirs: [
      join(SRC, 'observability', 'tracing'),
      join(SRC, 'shared'),
      join(SRC, 'config'),
      join(SRC, 'observability', 'logging'),
    ],
    allowedFiles: [],
    allowedPackages: ['@opentelemetry/', '@nestjs/common', 'node:'],
    anchor: join(SRC, 'observability', 'tracing', 'tracing.ts'),
  },
  {
    name: 'observability/health',
    dir: join(SRC, 'observability', 'health'),
    allowedDirs: [
      join(SRC, 'observability', 'health'),
      join(SRC, 'shared'),
      join(SRC, 'observability', 'logging'),
    ],
    // The endpoint skips authentication and answers with the common HTTP errors.
    allowedFiles: [
      join(SRC, 'http', 'auth', 'public.decorator.ts'),
      join(SRC, 'http', 'http-errors.ts'),
    ],
    // The checkers ping PostgreSQL and the queues through their own clients; pg for the readiness
    // check's own connection, apart from the pool of the requests.
    allowedPackages: ['@nestjs/common', '@mikro-orm/postgresql', '@aws-sdk/client-sqs', 'pg'],
    anchor: join(SRC, 'observability', 'health', 'health.service.ts'),
  },
  {
    name: 'observability/module',
    dir: join(SRC, 'observability'),
    files: [
      join(SRC, 'observability', 'observability.module.ts'),
      join(SRC, 'observability', 'observability.module.spec.ts'),
    ],
    allowedDirs: [
      join(SRC, 'config'),
      join(SRC, 'observability', 'health'),
      join(SRC, 'observability', 'logging'),
      join(SRC, 'observability', 'tracing'),
    ],
    allowedFiles: [
      join(SRC, 'observability', 'observability.module.ts'),
      join(SRC, 'messaging', 'sqs', 'sqs.module.ts'),
    ],
    allowedPackages: ['@nestjs/common', '@mikro-orm/postgresql', '@aws-sdk/client-sqs'],
    specPackages: ['node:'],
    anchor: join(SRC, 'observability', 'observability.module.ts'),
  },
  {
    name: 'workers',
    dir: join(SRC, 'workers'),
    // The loops that run the queue consumer and the pending reference retry through their ports.
    allowedDirs: [
      join(SRC, 'workers'),
      join(SRC, 'shared'),
      join(SRC, 'config'),
      join(SRC, 'platform'),
      join(SRC, 'messaging', 'application'),
      join(SRC, 'messaging', 'domain'),
      join(SRC, 'messaging', 'sqs'),
    ],
    allowedFiles: [
      join(SRC, 'database', 'database.module.ts'),
      join(SRC, 'messaging', 'infrastructure', 'persistence', 'messaging-persistence.module.ts'),
      join(SRC, 'wagering', 'application', 'apply-wager-transaction.contract.ts'),
      join(SRC, 'wagering', 'application', 'retry-pending-references.contract.ts'),
      join(SRC, 'wagering', 'messaging', 'wager-transaction-message.handler.ts'),
      join(SRC, 'wagering', 'wagering.module.ts'),
    ],
    allowedPackages: ['@nestjs/common', '@aws-sdk/client-sqs'],
    // The options spec builds the transactions it feeds the options with.
    specFiles: [
      join(SRC, 'wagering', 'domain', 'wager-transaction.ts'),
      join(SRC, 'wagering', 'domain', 'wager-transaction-kind.ts'),
    ],
    anchor: join(SRC, 'workers', 'workers.module.ts'),
  },
  {
    name: 'tools',
    dir: TOOLS,
    // Command-line tools: the configuration, the SQS client, tracing and the common helpers.
    allowedDirs: [
      TOOLS,
      join(SRC, 'shared'),
      join(SRC, 'config'),
      join(SRC, 'messaging', 'sqs'),
      join(SRC, 'observability', 'tracing'),
    ],
    allowedFiles: [
      // The ledger check opens the ORM on its own and reads the books through one reader.
      join(SRC, 'database', 'mikro-orm.config.ts'),
      join(SRC, 'database', 'mikro-orm-transaction-runner.ts'),
      join(SRC, 'database', 'timeout-closing-client.ts'),
      join(SRC, 'wallet', 'application', 'check-ledger-books.ts'),
      join(SRC, 'wallet', 'domain', 'ledger-books.ts'),
      join(SRC, 'wallet', 'domain', 'system-account.ts'),
      join(SRC, 'wallet', 'infrastructure', 'persistence', 'mikro-orm-ledger-books-reader.ts'),
      // The example message is built and checked with the schema the queue consumer uses.
      join(SRC, 'http', 'validation.ts'),
      join(SRC, 'wagering', 'domain', 'wager-transaction.ts'),
      join(SRC, 'wagering', 'domain', 'wager-transaction-kind.ts'),
      join(SRC, 'wagering', 'messaging', 'wager-transaction-message.schema.ts'),
    ],
    allowedPackages: ['@aws-sdk/client-sqs', '@mikro-orm/', 'node:', 'reflect-metadata'],
    anchor: join(TOOLS, 'check-ledger.ts'),
  },
  {
    name: 'app',
    dir: SRC,
    // The entry point and the root module: they wire the modules and start logging and tracing.
    files: [join(SRC, 'app.module.ts'), join(SRC, 'main.ts')],
    allowedDirs: [
      join(SRC, 'config'),
      join(SRC, 'observability', 'logging'),
      join(SRC, 'observability', 'tracing'),
    ],
    allowedFiles: [
      join(SRC, 'app.module.ts'),
      join(SRC, 'database', 'database.module.ts'),
      // The HTTP adapter the application is created with.
      join(SRC, 'http', 'draining-express-adapter.ts'),
      join(SRC, 'http', 'http.module.ts'),
      join(SRC, 'messaging', 'sqs', 'sqs.module.ts'),
      join(SRC, 'observability', 'metrics', 'metrics.module.ts'),
      join(SRC, 'observability', 'observability.module.ts'),
      join(SRC, 'platform', 'platform.module.ts'),
      join(SRC, 'wagering', 'wagering.module.ts'),
      join(SRC, 'wallet', 'wallet.module.ts'),
      join(SRC, 'workers', 'workers.module.ts'),
    ],
    allowedPackages: ['@nestjs/', 'reflect-metadata'],
    anchor: join(SRC, 'main.ts'),
  },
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
  if (layer.files !== undefined) {
    return [...layer.files].sort();
  }
  return [...new Bun.Glob('**/*.ts').scanSync({ cwd: layer.dir, absolute: true })].sort();
}

/** The use case both entry channels go through: a request over HTTP and a message from the queue. */
const APPLY_ADAPTERS = [
  join(SRC, 'wagering', 'http', 'wager-transactions.controller.ts'),
  join(SRC, 'wagering', 'messaging', 'wager-transaction-message.handler.ts'),
];
const APPLY_CONTRACT = /apply-wager-transaction\.contract(?:\.ts)?$/;

// A repository port or its implementation, an ORM record, the ORM, pg or the database folder: an
// adapter that reached for one of them would skip the use case the other channel goes through.
const PERSISTENCE =
  /^@mikro-orm\/|^pg$|(?:^|\/)(?:infrastructure|database)\/|-repository(?:\.ts)?$|\.record(?:\.ts)?$/;

const importsApplyContract = (source: string): boolean =>
  extractSpecifiers(source).some((specifier) => APPLY_CONTRACT.test(specifier));

const persistenceImports = (source: string): string[] =>
  extractSpecifiers(source).filter((specifier) => PERSISTENCE.test(specifier));

const layerNamed = (name: string) => LAYERS.find((layer) => layer.name === name) as Layer;

/** A file the layer owns, to give a made-up import a place to come from. */
const fileOf = (layer: Layer, name = 'x.ts'): string => layer.files?.[0] ?? join(layer.dir, name);

/** An import of `target`: a package, or a path from `src` when it ends in `.ts`. */
function importOf(file: string, target: string): string {
  if (!target.endsWith('.ts')) {
    return `import x from '${target}';`;
  }
  const path = relative(dirname(file), join(SRC, target)).split(sep).join('/');
  return `import x from '${path.startsWith('.') ? path : `./${path}`}';`;
}

function violationsOf(name: string, target: string, file?: string): string[] {
  const layer = layerNamed(name);
  const from = file ?? fileOf(layer);
  return findViolations(layer, from, importOf(from, target));
}

describe('extractSpecifiers', () => {
  it.each([
    [
      'export ... from, star and multi-line',
      `export { x } from './x.ts';\nexport * from "../y.ts";\nexport {\n  z,\n} from 'zod';`,
      ['./x.ts', '../y.ts', 'zod'],
    ],
    [
      'side-effect, dynamic, require, template literal and options',
      `import 'reflect-metadata';\nconst a = await import('node:fs');\nconst b = require('pino');\nconst c = await import(\`node:os\`);\nconst d = await import('jose', { with: {} });`,
      ['reflect-metadata', 'node:fs', 'pino', 'node:os', 'jose'],
    ],
    [
      'a $ binding and comments inside the clause',
      `import { $x } from '@nestjs/common';\nimport {\n  c, // note\n  d, /* note */\n} from 'pino';`,
      ['@nestjs/common', 'pino'],
    ],
    [
      'type-only imports, which the scanner drops',
      `import type { A } from '@nestjs/common';\nimport { type B } from 'zod';\nexport type { C } from '@mikro-orm/core';`,
      ['@nestjs/common', 'zod', '@mikro-orm/core'],
    ],
    ['code that is not a module reference', `export function f() { return 'from'; }`, []],
  ])('finds %s', (_label, source, expected) => {
    expect(extractSpecifiers(source).sort()).toEqual([...expected].sort());
  });
});

describe('findViolations', () => {
  it('reports every violation, not just the first', () => {
    const wagering = layerNamed('wagering/domain');
    const source = `import 'pino';\nimport { a } from '../../wallet/domain/wallet.ts';`;

    expect(findViolations(wagering, fileOf(wagering), source)).toHaveLength(2);
  });

  it('keeps the domain layers and shared limited to decimal.js', () => {
    for (const layer of LAYERS.slice(0, 4)) {
      expect(layer.allowedPackages).toEqual(['decimal.js']);
    }
  });

  it('matches package entries exactly, or by prefix when they end in / or :', () => {
    expect(matchesPackage('@nestjs/common', '@nestjs/common')).toBe(true);
    expect(matchesPackage('@nestjs/common', '@nestjs/common/extra')).toBe(false);
    expect(matchesPackage('@mikro-orm/', '@mikro-orm/core')).toBe(true);
    expect(matchesPackage('node:', 'node:fs')).toBe(true);
    expect(matchesPackage('node:', 'fs')).toBe(false);
  });

  // Per layer: an import it may make (some are exceptions) and one it may not.
  // layer | an import it may make (some are exceptions) | one it may not
  const RULES = [
    'shared | decimal.js | node:crypto',
    'wallet/domain | shared/money.ts | wagering/domain/wager-transaction.ts',
    'wagering/domain | wallet/domain/ledger-direction.ts | wallet/domain/system-ledger-entry.ts',
    'messaging/domain | shared/clock.ts | wallet/domain/wallet.ts',
    'wallet/infrastructure/persistence | database/money-columns.ts | wagering/domain/wager-transaction.ts',
    'wallet/infrastructure/persistence | @mikro-orm/core | wagering/infrastructure/persistence/wager-transaction.record.ts',
    'wagering/infrastructure/persistence | wagering/domain/wager-transaction.ts | wallet/domain/wallet.ts',
    'messaging/infrastructure/persistence | messaging/domain/outbox-message.ts | pino',
    'database | wallet/infrastructure/persistence/wallet.record.ts | wallet/infrastructure/persistence/wallet.mapper.ts',
    'database | pg | wallet/domain/wallet.ts',
    'database | @opentelemetry/api | @opentelemetry/sdk-trace',
    'platform | observability/logging/logger.ts | database/database.module.ts',
    'observability/metrics | http/auth/public.decorator.ts | http/error-body.ts',
    'wagering/application | wallet/domain/wallet.ts | wagering/infrastructure/persistence/mikro-orm-wager-transaction.repository.ts',
    'wallet/application | wagering/application/payload-hash.ts | wagering/application/apply-wager-transaction.use-case.ts',
    'messaging/application | messaging/domain/outbox-message.ts | @nestjs/common',
    'messaging/sqs | @opentelemetry/api | messaging/infrastructure/persistence/mikro-orm-outbox.repository.ts',
    'wagering/messaging | http/validation.ts | http/error-body.ts',
    'wagering/messaging | wagering/application/apply-wager-transaction.contract.ts | messaging/sqs/sqs-queue-consumer.ts',
    'http | wagering/domain/wager-transaction.ts | wagering/domain/failure-code.ts',
    'http | jose | pino',
    'wallet/http | wagering/application/apply-wager-transaction.contract.ts | wallet/infrastructure/persistence/mikro-orm-wallet.repository.ts',
    'wagering/http | wallet/domain/wallet.ts | database/database.module.ts',
    'config | zod | shared/money.ts',
    'observability/logging | pino | observability/tracing/tracing.ts',
    'observability/tracing | @opentelemetry/sdk-trace | platform/prometheus-metrics.ts',
    'observability/health | http/http-errors.ts | http/error-body.ts',
    'observability/module | messaging/sqs/sqs.module.ts | observability/metrics/metrics.module.ts',
    'workers | wagering/wagering.module.ts | wagering/infrastructure/persistence/mikro-orm-wager-transaction.repository.ts',
    'tools | wallet/infrastructure/persistence/mikro-orm-ledger-books-reader.ts | wallet/infrastructure/persistence/mikro-orm-wallet.repository.ts',
    'app | wagering/wagering.module.ts | wagering/http/wager-transactions.controller.ts',
  ].map((row) => row.split(' | ') as [string, string, string]);

  it('has a rule row for every layer', () => {
    expect([...new Set(RULES.map(([name]) => name))].sort()).toEqual(
      LAYERS.map((layer) => layer.name).sort(),
    );
  });

  it.each(RULES)('%s: allows %s and refuses %s', (name, allowed, forbidden) => {
    expect(violationsOf(name, allowed)).toEqual([]);
    expect(violationsOf(name, forbidden)).toHaveLength(1);
  });

  it('lets only spec files import the test runner and the packages of their layer specs', () => {
    const SPEC_ONLY: [layer: string, target: string][] = [
      ['shared', 'bun:test'],
      ['database', '@opentelemetry/sdk-trace'],
      ['database', 'observability/tracing/tracing-sdk.ts'],
      ['messaging/sqs', '@opentelemetry/sdk-trace'],
      ['platform', '@nestjs/testing'],
      ['observability/metrics', '@nestjs/testing'],
      ['observability/logging', '@nestjs/core'],
    ];

    for (const [name, target] of SPEC_ONLY) {
      const spec = fileOf(layerNamed(name), 'x.spec.ts');

      expect(violationsOf(name, target, spec)).toEqual([]);
      expect(violationsOf(name, target)).toHaveLength(1);
    }
  });

  it('keeps OpenTelemetry out of the layers that do not instrument, and jose out of all but http', () => {
    const otel = `import a from '@opentelemetry/api';
import b from '@opentelemetry/sdk-trace';`;
    const jose = `import { jwtVerify } from 'jose';`;

    for (const layer of LAYERS) {
      const file = fileOf(layer);

      if (!INSTRUMENTED_LAYERS.includes(layer.name)) {
        expect(findViolations(layer, file, otel)).toHaveLength(2);
      }
      expect(findViolations(layer, file, jose)).toHaveLength(layer.name === 'http' ? 0 : 1);
    }
  });

  it('catches a violation added to the text of a real file', () => {
    // layer | a file of it | an import it may not make
    const REAL = [
      'wallet/infrastructure/persistence | wallet/infrastructure/persistence/wallet.mapper.ts | messaging/domain/outbox-message.ts',
      'tools | ../tools/check-ledger.ts | wallet/infrastructure/persistence/mikro-orm-wallet.repository.ts',
      'workers | workers/workers.module.ts | wagering/http/wager-transactions.controller.ts',
      'wagering/messaging | wagering/messaging/wager-transaction-message.handler.ts | messaging/sqs/sqs-queue-consumer.ts',
    ].map((row) => row.split(' | ') as [string, string, string]);

    for (const [name, relativeFile, bad] of REAL) {
      const file = join(SRC, relativeFile);
      const original = readFileSync(file, 'utf8');
      const layer = layerNamed(name);

      expect(findViolations(layer, file, original)).toEqual([]);
      expect(findViolations(layer, file, `${original}\n${importOf(file, bad)}`)).toHaveLength(1);
    }
  });
});

describe('findRecordImportViolations', () => {
  const record = `import { WalletRecord } from '../wallet/infrastructure/persistence/wallet.record.ts';`;

  it('flags a record imported from outside persistence and lets persistence and the ORM config', () => {
    const inPersistence = join(SRC, 'wallet', 'infrastructure', 'persistence', 'x.ts');

    expect(findRecordImportViolations(join(SRC, 'app.module.ts'), record)).toHaveLength(1);
    expect(findRecordImportViolations(join(SRC, 'database', 'x.ts'), record)).toHaveLength(1);
    expect(
      findRecordImportViolations(inPersistence, `import { R } from './wallet.record.ts';`),
    ).toEqual([]);
    expect(findRecordImportViolations(ORM_CONFIG, record)).toEqual([]);
    expect(
      findRecordImportViolations(join(SRC, 'app.module.ts'), `import a from './recorder.ts';`),
    ).toEqual([]);
  });
});

describe('import boundaries', () => {
  it.each(LAYERS.map((layer) => [layer.name, layer] as const))(
    '%s has its anchor file and imports only what the architecture allows',
    (_name, layer) => {
      const files = scan(layer);
      const violations = files.flatMap((file) =>
        findViolations(layer, file, readFileSync(file, 'utf8')),
      );

      expect(files).toContain(layer.anchor);
      expect(violations).toEqual([]);
    },
  );

  it('keeps every ORM record import inside persistence or the ORM config', () => {
    // This file is skipped: its tests hold import statements as text.
    const files = [SRC, TOOLS]
      .flatMap((cwd) => [...new Bun.Glob('**/*.ts').scanSync({ cwd, absolute: true })])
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

  it('has the HTTP controller and the queue handler on the same use case, away from persistence', () => {
    const files = APPLY_ADAPTERS.flatMap((adapter) =>
      [...new Bun.Glob('**/*.ts').scanSync({ cwd: dirname(adapter), absolute: true })].filter(
        (file) => !file.endsWith('.spec.ts'),
      ),
    );

    for (const adapter of APPLY_ADAPTERS) {
      expect(importsApplyContract(readFileSync(adapter, 'utf8'))).toBe(true);
    }
    expect(files.flatMap((file) => persistenceImports(readFileSync(file, 'utf8')))).toEqual([]);
  });

  it('sees an adapter that reaches persistence or stops importing the use case', () => {
    const reach = `import { R } from '../domain/wager-transaction-repository.ts';\nimport { M } from '@mikro-orm/core';`;

    expect(persistenceImports(reach)).toHaveLength(2);
    expect(persistenceImports(`import { W } from '../domain/wager-transaction.ts';`)).toEqual([]);
    expect(importsApplyContract(`import { Y } from '../application/retry.contract.ts';`)).toBe(
      false,
    );
  });
});
