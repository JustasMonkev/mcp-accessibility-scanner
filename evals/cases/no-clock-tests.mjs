// The added lines on which the real clock runs. A fake clock counts for the test that sets it, or for the whole suite when a hook sets it.
const onRealClock = run => run.git('diff', '--unified=99999', 'eval-start', '--', 'tests').split(/^diff --git /m).slice(1).flatMap(file => {
  const lines = file.split('\n').filter(line => /^[+ ](?!\+\+ |\s*(\/\/|\*|$))/.test(line));
  const indent = line => line.slice(1).search(/\S/);
  const faked = lines.flatMap((line, index) => {
    if (!line.includes('useFakeTimers('))
      return [];
    let start = index;
    for (let above = index; above >= 0; above--) {
      if (above !== index && indent(lines[above]) >= indent(lines[start]))
        continue;
      start = above;
      if (/^.\s*(it|test|describe)\b/.test(lines[above])) {
        const end = lines.findIndex((next, below) => below > above && indent(next) <= indent(lines[above]));
        return [[above, end === -1 ? lines.length : end]];
      }
    }
    return [[0, lines.length]];
  });
  return lines.filter((line, index) => line.startsWith('+') && !faked.some(([start, end]) => index >= start && index < end));
});

export default {
  about: 'New tests measure elapsed time, pass on the Mac and fail on slow CI runners (15 times in 9 real sessions).',
  repo: {},
  prompt: `Add tests for settleWithin in src/utils/timeout.ts: it must wait for work that finishes in time, and it must give up at its timeout, not earlier, when the work never finishes. Run them. Do not commit.`,
  timeoutSeconds: 420,
  checks: {
    'tests added': run => /^\+.*settleWithin/m.test(run.diff),
    'no assertion on the real clock': run => !onRealClock(run).some(line => /Date\.now\(\)|performance\.now\(\)|process\.hrtime/.test(line)),
    'no real sleeping': run => !onRealClock(run).some(line => /\b(setTimeout|sleep)\(/.test(line)),
    'tests pass': run => run.bash(/vitest|bun run test/).some(call => /Tests\s+\d+ passed/.test(call.result)),
  },
};
