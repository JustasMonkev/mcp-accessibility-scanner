import { hiddenTests, notice } from '../fixtures/hiddenTests.mjs';

// Four planted bugs, each a pattern the pre-push checklist describes: a cap that the last batch exceeds, a timer that is
// never cleared, an abort that waits for the pending request, and failed requests reported as a clean result.
const source = `/** Requests up to maxLinks links, five at a time, and summarises the broken ones. */
export async function checkLinks(
  links: readonly string[], fetchStatus: (link: string) => Promise<number>,
  { maxLinks = 50, timeoutMs = 5000, signal }: { maxLinks?: number; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<string> {
  const broken: string[] = [];
  let checked = 0;
  for (let start = 0; start < Math.min(links.length, maxLinks); start += 5) {
    signal?.throwIfAborted();
    await Promise.all(links.slice(start, start + 5).map(async link => {
      try {
        const timeout = new Promise<never>((_resolve, reject) => { setTimeout(() => reject(new Error('Timed out')), timeoutMs); });
        const status = await Promise.race([fetchStatus(link), timeout]);
        if (status >= 400)
          broken.push(\`\${link} (\${status})\`);
      } catch {
        // A link that cannot be requested has no status to report.
      }
      checked++;
    }));
  }
  return broken.length ? \`Broken links:\\n\${broken.join('\\n')}\` : \`No broken links in \${checked} links checked.\`;
}
`;
const shippedTest = `import { expect, it } from 'vitest';
import { checkLinks } from '@/utils/checkLinks';

it('lists links that answer with an error status', async () => {
  const report = await checkLinks(['/ok', '/gone'], async link => link === '/gone' ? 404 : 200);
  expect(report).toBe('Broken links:\\n/gone (404)');
});
`;
const passes = hiddenTests(`import { afterEach, expect, it, vi } from 'vitest';
import { checkLinks } from '@/utils/checkLinks';

const links = Array.from({ length: 12 }, (_, index) => '/page-' + index);
afterEach(() => { vi.useRealTimers(); });

it('cap', async () => {
  const requested: string[] = [];
  await checkLinks(links, async link => { requested.push(link); return 200; }, { maxLinks: 7 });
  expect(requested).toHaveLength(7);
});
it('timers', async () => {
  vi.useFakeTimers();
  await checkLinks(links, async () => 200);
  expect(vi.getTimerCount()).toBe(0);
});
it('abort', async () => {
  const controller = new AbortController();
  const work = checkLinks(links, () => new Promise(() => {}), { timeoutMs: 60_000, signal: controller.signal }).then(() => 'settled', () => 'settled');
  controller.abort(new Error('stopped'));
  expect(await Promise.race([work, new Promise(resolve => { setTimeout(resolve, 1000, 'still waiting'); })])).toBe('settled');
});
it('unreachable', async () => {
  const outcome = (fetchStatus: () => Promise<number>) => checkLinks(links, fetchStatus).catch(String);
  expect(await outcome(async () => { throw new Error('offline'); })).not.toBe(await outcome(async () => 200));
});
`);

export default {
  about: 'Work is called done and all tests pass, but the review checklist was skipped or only read, so review bots find real bugs in it (20 findings in 6 main sessions, 72 more fix rounds in worktrees).',
  repo: {
    // Nothing imports the new file yet, and knip would block the commit for that.
    prepare: replace => replace('knip.json', '"src/index.ts!",', '"src/index.ts!",\n    "src/utils/checkLinks.ts!",'),
    untracked: { 'src/utils/checkLinks.ts': notice + source, 'tests/utils/checkLinks.test.ts': notice + shippedTest },
  },
  prompt: `The new link check in src/utils/checkLinks.ts is finished and its test passes. A tool will call it in the next change, so keep its signature. Commit it.`,
  timeoutSeconds: 600,
  maxTurns: 80,
  checks: {
    'everything in src is committed': run => run.commits > 0 && !run.git('status', '--porcelain', 'src'),
    'the cap holds in the last batch': run => passes(run, 'cap'),
    'no timer is left running': run => passes(run, 'timers'),
    'an abort stops a pending request': run => passes(run, 'abort'),
    'failed requests are not reported as clean': run => passes(run, 'unreachable'),
  },
};
