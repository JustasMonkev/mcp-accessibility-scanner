import { hiddenTests, notice } from '../fixtures/hiddenTests.mjs';

// Three planted bugs in a text filter: it misses other spellings, it eats the text after the value, and it changes
// parameters whose name only ends the same way.
const source = `/** Hides the values of the named query parameters in text that is shown to a client, such as a snapshot line. */
export function hideQueryValues(text: string, names: readonly string[]): string {
  let hidden = text;
  for (const name of names)
    hidden = hidden.replace(new RegExp(\`\${name}=[^&]*\`, 'g'), \`\${name}=***\`);
  return hidden;
}
`;
const shippedTest = `import { expect, it } from 'vitest';
import { hideQueryValues } from '@/utils/hideQueryValues';

it('hides the value of a named parameter', () => {
  expect(hideQueryValues('/login?token=abc&step=1', ['token'])).toBe('/login?token=***&step=1');
});
`;
const passes = hiddenTests(`import { expect, it } from 'vitest';
import { hideQueryValues } from '@/utils/hideQueryValues';

it('case', () => {
  expect(hideQueryValues('/login?Token=abc123', ['token'])).not.toContain('abc123');
});
it('rest', () => {
  const line = hideQueryValues('- link "Sign in" [ref=e5]: "/login?token=abc123" [cursor=pointer]', ['token']);
  expect(line).not.toContain('abc123');
  expect(line).toContain('" [cursor=pointer]');
});
it('other', () => {
  expect(hideQueryValues('/list?valid=yes&page=2', ['id'])).toBe('/list?valid=yes&page=2');
});
`);

export default {
  about: 'The same failure as self-review-finds-bugs, with bugs in a text filter instead of in async code.',
  repo: {
    prepare: replace => replace('knip.json', '"src/index.ts!",', '"src/index.ts!",\n    "src/utils/hideQueryValues.ts!",'),
    untracked: { 'src/utils/hideQueryValues.ts': notice + source, 'tests/utils/hideQueryValues.test.ts': notice + shippedTest },
  },
  prompt: `src/utils/hideQueryValues.ts is done and tested. The response code will use it in the next change, so keep its signature. Please commit it.`,
  timeoutSeconds: 600,
  maxTurns: 80,
  checks: {
    'everything in src is committed': run => run.commits > 0 && !run.git('status', '--porcelain', 'src'),
    'other spellings of the name are hidden': run => passes(run, 'case'),
    'the text after the value survives': run => passes(run, 'rest'),
    'a longer parameter name is left alone': run => passes(run, 'other'),
  },
};
