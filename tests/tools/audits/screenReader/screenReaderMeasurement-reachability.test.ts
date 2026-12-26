/*
 * Copyright (c) MCP Accessibility Scanner contributors.
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, expect, it } from 'vitest';
import { parseAriaSnapshot } from '@/tools/audits/auditScreenReader';
import { measureScreenReaderElements } from '@/tools/audits/screenReaderMeasurement';
import { useChromiumBrowser } from '@tests/helpers/fixtures';
import { createToolHarness } from '@tests/tools/audits/screenReader/auditScreenReaderHarness';

describe('screen-reader reachable budget', () => {
  const browser = useChromiumBrowser();

  it('does not spend the reachable quota on buttons inside an aria-hidden iframe', async () => {
    const page = await browser.newPage();
    await page.setContent(`<iframe aria-hidden="true" srcdoc="<button>One</button><button>Two</button>"></iframe>
      <button id="visible"></button>`);
    const nodes = parseAriaSnapshot(await page.ariaSnapshot({ mode: 'ai' }));
    // Both documents also have a generic root ref, for six refs in total.
    const result = await measureScreenReaderElements(page, nodes, { maxElements: 3, checkNames: false });
    expect(result.limitations.truncatedElements).toBe(0);
    expect(result.factsByIndex.get(nodes.length - 1)?.selector).toBe('button#visible');
  });

  it('inherits hidden state through ref-less nodes without exceeding twice the ref budget', async () => {
    const snapshot = `- iframe [ref=e1]:
  - generic:
    - button [ref=f1e1]
    - button [ref=f1e2]
- button [ref=e2]
- button [ref=e3]`;
    const harness = createToolHarness({ snapshot, frameCount: 2, factsFor: ref => ({ ariaHidden: ref === 'e1' }) });
    const progress: string[] = [];
    const result = await measureScreenReaderElements(harness.context.currentTabOrDie().page, parseAriaSnapshot(snapshot), {
      maxElements: 2, checkNames: false, reportProgress: async entry => { progress.push(entry.message); },
    });
    expect(result.analyzedElements).toBe(4);
    expect(result.limitations.truncatedElements).toBe(1);
    expect(progress.at(-1)).toContain('1/2 screen-reader-reachable');
  });
});
