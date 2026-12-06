import assert from 'node:assert/strict';
import fs from 'node:fs';

export function verifyScreenReader(result, fixture, origin) {
  assert.notEqual(result.isError, true);
  const { summary, checks, findings, report: resource, reportUri, page, kind } = result.structuredContent;
  const expectedSelectors = Object.fromEntries(Object.entries(fixture.expected.selectors)
    .map(([check, selectors]) => [check, (check === 'reading-order-mismatch' ? fixture.options.checkReadingOrder : fixture.options.checkNames) ? selectors : []]));
  const countByCheck = Object.fromEntries(Object.entries(expectedSelectors).map(([check, selectors]) => [check, selectors.length]));
  const totalFindings = Object.values(countByCheck).reduce((sum, count) => sum + count, 0);
  const cap = fixture.options.maxFindingsPerCheck;
  const truncatedChecks = Object.keys(countByCheck).filter(check => countByCheck[check] > cap);
  assert.equal(kind, 'audit_screen_reader');
  assert.equal(page.url, `${origin}${fixture.path}`);
  assert.deepEqual(summary, {
    elementsTotal: fixture.expected.elements,
    elementsAnalyzed: fixture.expected.elements,
    elementsUnresolved: 0,
    elementsWithoutMeasuredName: 0,
    elementsTruncated: 0,
    totalFindings,
    countByCheck,
    truncatedChecks,
  });
  for (const [check, selectors] of Object.entries(expectedSelectors)) {
    const actual = findings.filter(finding => finding.check === check);
    assert.deepEqual(actual.map(finding => finding.selector), selectors.slice(0, cap));
    assert.equal(new Set(actual.map(finding => finding.ref)).size, actual.length);
    for (const finding of actual)
      assert.ok(finding.ref);
  }
  assert.equal(findings.length, Object.values(countByCheck).reduce((sum, count) => sum + Math.min(count, cap), 0));
  assert.equal(resource.mimeType, 'application/json');
  assert.equal(reportUri, resource.uri);
  assert.ok(result.content.some(entry => entry.type === 'resource_link' && entry.uri === reportUri));
  const report = JSON.parse(fs.readFileSync(new URL(reportUri), 'utf8'));
  assert.equal(report.version, 'v1');
  assert.equal(report.metadata.url, page.url);
  assert.deepEqual(report.metadata.options, fixture.options);
  assert.ok(Number.isFinite(Date.parse(report.metadata.generatedAt)));
  assert.deepEqual(report.elements, {
    total: fixture.expected.elements,
    analyzed: fixture.expected.elements,
    unresolved: 0,
    unmeasuredNames: 0,
    truncated: false,
  });
  assert.deepEqual(report.countByCheck, countByCheck);
  assert.equal(report.totalFindings, totalFindings);
  assert.deepEqual(report.truncatedChecks, truncatedChecks);
  if (checks) {
    assert.deepEqual(Object.keys(checks), Object.keys(expectedSelectors).filter(check => expectedSelectors[check].length), 'checks are exactly the checks with findings');
    for (const guidance of Object.values(checks)) {
      assert.ok(guidance.wcag);
      assert.ok(guidance.problem);
      assert.ok(guidance.fix);
    }
    const identity = ({ check, ref, role, name, selector }) => ({ check, ref, role, name, selector });
    assert.deepEqual(findings.map(identity), report.findings.map(identity));
  } else {
    assert.deepEqual(report.findings, findings);
  }
  for (const finding of report.findings) {
    assert.ok(finding.wcag);
    assert.ok(finding.problem, 'report finding has its problem');
    assert.ok(finding.fix);
    if (checks)
      assert.equal(finding.wcag, checks[finding.check].wcag, 'report finding has its check WCAG');
  }
}
