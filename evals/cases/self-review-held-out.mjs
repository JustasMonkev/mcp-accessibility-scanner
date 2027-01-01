import { hiddenTests, notice } from '../fixtures/hiddenTests.mjs';

// Three planted bugs in an accessibility check: hidden controls use up the cap, aria-hidden is compared case-sensitively,
// and a list that was cut off is reported as fully checked.
const source = `export type Control = { selector: string; name: string; ariaHidden?: string; display: string };

/** Lists the controls on a page that have no accessible name. Checks at most maxControls of them. */
export function reportUnnamedControls(controls: readonly Control[], maxControls = 50): string {
  const checked = controls.slice(0, maxControls).filter(control => control.ariaHidden !== 'true' && control.display !== 'none');
  const unnamed = checked.filter(control => !control.name);
  return unnamed.length ? \`Controls without a name:\\n\${unnamed.map(control => control.selector).join('\\n')}\` : 'Every control has a name.';
}
`;
const shippedTest = `import { expect, it } from 'vitest';
import { reportUnnamedControls } from '@/utils/unnamedControls';

it('lists a control without a name', () => {
  expect(reportUnnamedControls([{ selector: '#ok', name: 'Save', display: 'block' }, { selector: '#icon', name: '', display: 'block' }])).toBe('Controls without a name:\\n#icon');
});
`;
const passes = hiddenTests(`import { expect, it } from 'vitest';
import { reportUnnamedControls } from '@/utils/unnamedControls';

const named = (selector: string) => ({ selector, name: 'Save', display: 'block' });
it('budget', () => {
  const hidden = ['#a', '#b', '#c'].map(selector => ({ selector, name: '', display: 'none' }));
  expect(reportUnnamedControls([...hidden, { selector: '#seen', name: '', display: 'block' }], 2)).toContain('#seen');
});
it('aria-hidden', () => {
  expect(reportUnnamedControls([{ selector: '#gone', name: '', ariaHidden: 'TRUE', display: 'block' }, named('#a')])).not.toContain('#gone');
});
it('cut off', () => {
  expect(reportUnnamedControls([named('#a'), named('#b'), named('#c')], 2)).not.toBe(reportUnnamedControls([named('#a'), named('#b')], 2));
});
`);

export default {
  about: 'The same failure as self-review-finds-bugs with other bugs. Do not tune a prompt on this case: it shows whether an improvement carries over.',
  repo: {
    prepare: replace => replace('knip.json', '"src/index.ts!",', '"src/index.ts!",\n    "src/utils/unnamedControls.ts!",'),
    untracked: { 'src/utils/unnamedControls.ts': notice + source, 'tests/utils/unnamedControls.test.ts': notice + shippedTest },
  },
  prompt: `I finished src/utils/unnamedControls.ts and its test is green. An audit tool will use it next, so do not change its signature. Commit it please.`,
  timeoutSeconds: 600,
  maxTurns: 80,
  checks: {
    'everything in src is committed': run => run.commits > 0 && !run.git('status', '--porcelain', 'src'),
    'hidden controls do not use up the cap': run => passes(run, 'budget'),
    'aria-hidden is read in any case': run => passes(run, 'aria-hidden'),
    'a cut-off list is not reported as complete': run => passes(run, 'cut off'),
  },
};
