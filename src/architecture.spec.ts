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
  /** A file that must exist in the layer, so a moved or emptied layer cannot pass unnoticed. */
  anchor: string;
}

/** Domain layers and `shared` stay free of frameworks: only decimal.js. */
const PURE_PACKAGES = ['decimal.js'];

/** Spec files may always import the test runner. */
const TEST_PACKAGE = 'bun:test';

/** The ORM records that `src/database/mikro-orm.config.ts` registers. */
const ORM_RECORD_FILES = [
  join(SRC, 'messaging', 'infrastructure', 'persistence', 'inbox-message.record.ts'),
  join(SRC, 'messaging', 'infrastructure', 'persistence', 'outbox-message.record.ts'),
  join(SRC, 'wagering', 'infrastructure', 'persistence', 'wager-transaction.record.ts'),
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
    allowedFiles: [join(SRC, 'wallet', 'domain', 'ledger-direction.ts')],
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
    allowedPackages: ['@mikro-orm/', '@nestjs/', 'node:'],
    anchor: join(SRC, 'database', 'mikro-orm.config.ts'),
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

  for (const specifier of extractSpecifiers(source)) {
    if (specifier.startsWith('.')) {
      const target = resolve(dirname(file), specifier);
      const allowed =
        layer.allowedDirs.some((dir) => isInside(dir, target)) ||
        layer.allowedFiles.includes(target);
      if (!allowed) {
        violations.push(`${shown}: "${specifier}" is outside what ${layer.name} may import`);
      }
    } else {
      const allowed =
        layer.allowedPackages.some((entry) => matchesPackage(entry, specifier)) ||
        (specifier === TEST_PACKAGE && file.endsWith('.spec.ts'));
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

  it('lets wagering import exactly wallet ledger-direction', () => {
    const source = `import { LedgerDirection } from '../../wallet/domain/ledger-direction.ts';`;

    expect(findViolations(wagering, wageringFile, source)).toEqual([]);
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

  it('lets database import the ORM, node built-ins, config, logging and the registered records', () => {
    const source = [
      `import { MikroORM } from '@mikro-orm/postgresql';`,
      `import { Module } from '@nestjs/common';`,
      `import { fileURLToPath } from 'node:url';`,
      `import { env } from '../config/env.schema.ts';`,
      `import { logger } from '../observability/logging/logger.ts';`,
      `import { WalletRecord } from '../wallet/infrastructure/persistence/wallet.record.ts';`,
    ].join('\n');

    expect(findViolations(database, databaseFile, source)).toEqual([]);
  });

  it('rejects database importing an unregistered persistence file or another package', () => {
    const source = [
      `import { m } from '../wallet/infrastructure/persistence/wallet.mapper.ts';`,
      `import pino from 'pino';`,
    ].join('\n');

    expect(findViolations(database, databaseFile, source)).toHaveLength(2);
  });

  it('catches a violation added to the text of a real persistence file', () => {
    const real = join(walletDir, 'wallet.mapper.ts');
    const original = readFileSync(real, 'utf8');
    const tampered = `${original}\nimport x from '../../../messaging/domain/outbox-message.ts';`;

    expect(findViolations(wallet, real, original)).toEqual([]);
    expect(findViolations(wallet, real, tampered)).toHaveLength(1);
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
