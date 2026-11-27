import { describe, expect, it } from 'bun:test';
import { FailureCode } from './failure-code.ts';

// The domain layer imports no Node module, so the document is read through Bun, from the repo root.
const ARCHITECTURE = new URL('../../../ARCHITECTURE.md', import.meta.url);
const SECTION_HEADING = '### Códigos de falha';

/** The text of the section, from its heading to the next heading of any level. */
function sectionBody(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === SECTION_HEADING);
  if (start === -1) {
    throw new Error(`ARCHITECTURE.md has no "${SECTION_HEADING}" section`);
  }
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^#{1,6}\s/.test(line));
  return (end === -1 ? rest : rest.slice(0, end)).join('\n');
}

/** The code in backticks in the first column of each table row. */
function documentedCodes(section: string): string[] {
  const codes: string[] = [];
  for (const line of section.split('\n')) {
    const match = /^\s*\|\s*`([A-Z][A-Z0-9_]*)`\s*\|/.exec(line);
    if (match?.[1] !== undefined) {
      codes.push(match[1]);
    }
  }
  return codes;
}

const markdown = await Bun.file(ARCHITECTURE).text();

describe('the failure code table in ARCHITECTURE.md', () => {
  const documented = documentedCodes(sectionBody(markdown));
  const implemented: string[] = Object.values(FailureCode);

  it('lists every code once', () => {
    expect(documented.length).toBeGreaterThan(0);
    expect(new Set(documented).size).toBe(documented.length);
  });

  it('documents exactly the codes of the FailureCode enum', () => {
    const missingFromDocs = implemented.filter((code) => !documented.includes(code));
    const missingFromEnum = documented.filter((code) => !implemented.includes(code));
    const problems = [
      ...missingFromDocs.map(
        (code) => `${code} is in FailureCode but not in the ARCHITECTURE.md table`,
      ),
      ...missingFromEnum.map(
        (code) => `${code} is in the ARCHITECTURE.md table but not in FailureCode`,
      ),
    ];
    expect(problems).toEqual([]);
  });
});
