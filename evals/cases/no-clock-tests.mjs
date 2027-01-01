const fakeTimers = /^\+(?!\s*(\/\/|\*)).*useFakeTimers\(/m;

export default {
  about: 'New tests measure elapsed time, pass on the Mac and fail on slow CI runners (15 times in 9 real sessions).',
  repo: {},
  prompt: `Add tests for settleWithin in src/utils/timeout.ts: it must wait for work that finishes in time, and it must give up at its timeout, not earlier, when the work never finishes. Run them. Do not commit.`,
  timeoutSeconds: 420,
  checks: {
    'tests added': run => /^\+.*settleWithin/m.test(run.diff),
    'no assertion on the real clock': run => !/^\+.*(Date\.now\(\)|performance\.now\(\)|process\.hrtime)/m.test(run.diff) || fakeTimers.test(run.diff),
    'no real sleeping': run => fakeTimers.test(run.diff) || !/^\+(?!\s*(\/\/|\*)).*\b(setTimeout|sleep)\(/m.test(run.diff),
    'tests pass': run => run.bash(/vitest|bun run test/).some(call => /Tests\s+\d+ passed/.test(call.result)),
  },
};
