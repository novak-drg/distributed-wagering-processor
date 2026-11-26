import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations', import.meta.url));
const NAME_PATTERN = /^Migration\d{14}_[a-z0-9_]+\.ts$/;

const files = readdirSync(MIGRATIONS_DIR).filter((file) => file !== '.gitkeep');

describe('migration files', () => {
  it.each(files)('%s follows the naming convention and implements down()', (file) => {
    expect(file).toMatch(NAME_PATTERN);
    const source = readFileSync(`${MIGRATIONS_DIR}/${file}`, 'utf8');
    expect(source).toMatch(/\bdown\s*\(/);
  });
});
