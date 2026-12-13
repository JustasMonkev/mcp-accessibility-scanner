import fs from 'node:fs';
import { measure } from '../../utils/telemetry.js';
import { safeIsoTimestampForFileName } from '../../utils/fileUtils.js';

import type { TabOwner } from '../../browser/tab.js';
import type { Response } from '../../response.js';

export type JsonReportResource = {
  path: string;
  uri: string;
  name: string;
  title: string | null;
  mimeType: string | null;
};

export async function reserveReportPath(context: Pick<TabOwner, 'outputFile'>, response: Response, reportFile: string | undefined, defaultPrefix: string): Promise<string> {
  const userChoseName = reportFile !== undefined;
  const reportPath = await context.outputFile(reportFile ?? `${defaultPrefix}-${safeIsoTimestampForFileName()}.json`, userChoseName);
  if (userChoseName)
    response.deleteFileOnError(reportPath);
  return reportPath;
}

export function fileResource(
  response: Response,
  path: string,
  resource: { name: string; title: string; description: string; mimeType: string }
): JsonReportResource {
  const link = response.addFileResourceLink(path, resource);
  return { path: response.formatFilePath(path), uri: link.uri, name: link.name, title: link.title ?? null, mimeType: link.mimeType ?? null };
}

export async function writeJsonReport(
  response: Response,
  path: string,
  report: unknown,
  resource: { name: string; title: string; description: string }
): Promise<JsonReportResource> {
  await measure('report.write', () => fs.promises.writeFile(path, JSON.stringify(report, null, 2), 'utf-8'));
  return fileResource(response, path, { ...resource, mimeType: 'application/json' });
}

export function orNone(lines: string[]): string[] {
  return lines.length ? lines : ['- None'];
}

export function renderCheckSummaryTable(
  totalFindings: number,
  countByCheck: Record<string, number>,
  truncatedChecks: readonly string[],
  maxFindingsPerCheck: number
): string[] {
  return [
    `Findings: ${totalFindings}`,
    'Check | Findings',
    '--- | ---',
    ...Object.entries(countByCheck).map(([check, count]) => `${check} | ${count}`),
    ...(truncatedChecks.length ? ['', `Showing at most ${maxFindingsPerCheck} findings per check; truncated: ${truncatedChecks.join(', ')}`] : []),
  ];
}
