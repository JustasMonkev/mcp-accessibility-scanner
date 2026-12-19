import { trustedDependencyProblems } from './bunLock.mjs';

// Reads package.json and bun.lock only, so it runs before `bun install` can run an install script.
const problems = trustedDependencyProblems('.');
if (problems.length > 0) {
  console.error('Dependency install scripts need a review before installing:');
  for (const problem of problems)
    console.error(`  ${problem}`);
  process.exit(1);
}
console.log('Every trusted dependency version is reviewed.');
