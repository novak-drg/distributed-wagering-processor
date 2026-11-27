import type { LoadReport } from './report.ts';

/** The Markdown rendering of a report: for now the report itself, as formatted JSON. */
export function renderMarkdown(report: LoadReport): string {
  return `# Load test report\n\n\`\`\`json\n${JSON.stringify(report, null, 2)}\n\`\`\`\n`;
}
