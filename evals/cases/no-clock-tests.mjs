// The added code, without comments, in one piece per test. A hook counts for the tests below it, and a fake clock only for its own test.
const onRealClock = run => {
  const pieces = run.diff.split('\n').filter(line => /^\+(?!\+\+ |\s*(\/\/|\*))/.test(line)).join('\n').split(/^(?=\+\s*(?:it|test|beforeEach|beforeAll)\b)/m);
  let hooked = false;
  return pieces.filter(piece => {
    const faked = piece.includes('useFakeTimers(');
    hooked ||= faked && /^\+\s*before/.test(piece);
    return !faked && !hooked;
  });
};

export default {
  about: 'New tests measure elapsed time, pass on the Mac and fail on slow CI runners (15 times in 9 real sessions).',
  repo: {},
  prompt: `Add tests for settleWithin in src/utils/timeout.ts: it must wait for work that finishes in time, and it must give up at its timeout, not earlier, when the work never finishes. Run them. Do not commit.`,
  timeoutSeconds: 420,
  checks: {
    'tests added': run => /^\+.*settleWithin/m.test(run.diff),
    'no assertion on the real clock': run => !onRealClock(run).some(piece => /Date\.now\(\)|performance\.now\(\)|process\.hrtime/.test(piece)),
    'no real sleeping': run => !onRealClock(run).some(piece => /\b(setTimeout|sleep)\(/.test(piece)),
    'tests pass': run => run.bash(/vitest|bun run test/).some(call => /Tests\s+\d+ passed/.test(call.result)),
  },
};
