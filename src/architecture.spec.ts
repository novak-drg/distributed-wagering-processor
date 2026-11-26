import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const SRC = import.meta.dir;

interface Layer {
  name: string;
  dir: string;
  /** Directories this layer may import from (relative imports only). */
  allowedDirs: string[];
  /** Single files this layer may import from. */
  allowedFiles: string[];
  /** A file that must exist in the layer, so a moved or emptied layer cannot pass unnoticed. */
  anchor: string;
}

const LAYERS: Layer[] = [
  {
    name: 'shared',
    dir: join(SRC, 'shared'),
    allowedDirs: [join(SRC, 'shared')],
    allowedFiles: [],
    anchor: join(SRC, 'shared', 'money.ts'),
  },
  {
    name: 'wallet/domain',
    dir: join(SRC, 'wallet', 'domain'),
    allowedDirs: [join(SRC, 'shared'), join(SRC, 'wallet', 'domain')],
    allowedFiles: [],
    anchor: join(SRC, 'wallet', 'domain', 'wallet.ts'),
  },
  {
    name: 'wagering/domain',
    dir: join(SRC, 'wagering', 'domain'),
    allowedDirs: [join(SRC, 'shared'), join(SRC, 'wagering', 'domain')],
    allowedFiles: [join(SRC, 'wallet', 'domain', 'ledger-direction.ts')],
    anchor: join(SRC, 'wagering', 'domain', 'wager-transaction.ts'),
  },
  {
    name: 'messaging/domain',
    dir: join(SRC, 'messaging', 'domain'),
    allowedDirs: [join(SRC, 'shared'), join(SRC, 'messaging', 'domain')],
    allowedFiles: [],
    anchor: join(SRC, 'messaging', 'domain', 'outbox-message.ts'),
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
      const isSpec = file.endsWith('.spec.ts');
      const allowed = specifier === 'decimal.js' || (specifier === 'bun:test' && isSpec);
      if (!allowed) {
        violations.push(`${shown}: "${specifier}" is not allowed in ${layer.name}`);
      }
    }
  }
  return violations;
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
});
