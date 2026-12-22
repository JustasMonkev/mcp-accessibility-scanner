# axe-core 4.14.0, patched

`axe.min.cjs` is built from the [axe-core v4.14.0 source](https://github.com/dequelabs/axe-core/tree/e797173108eadfa4355fe06af331791734e1757f) with the changes in `patches/`. The changes make scans faster and must not change any result. One difference is known: a form control named like a DOM method, such as `<button name="getBoundingClientRect">`, makes some published rules crash and report `incomplete`; this build skips calls it does not need, so the same rule can finish or name a different step in its error.

The build needs Chrome 111, Firefox 115 or Safari 16.4 or newer. axe-core, the patches and the built file are under the Mozilla Public License 2.0 (`LICENSE`). `LICENSE-3RD-PARTY.txt` covers the libraries bundled in the built file.

The built file is in git because building it needs the axe-core repository, pnpm and about 500 MB of its development dependencies. Never edit it by hand.

- Rebuild after changing a patch: `bun run build:axe`
- Check that the built file matches the source and patches: `bun run check:axe`. CI runs this when these files change.
- Change the engine: check out the commit above, apply the patches with `git am`, commit the change, and write them back with `git format-patch --no-signature --zero-commit -o <this directory>/patches <commit>`.
- Move to a new axe-core release: set `commit` in `scripts/build-axe.mjs` and the `axe-core` version in `package.json`, rebase the patches, then rebuild. `tests/tools/audits/axe-engine.test.ts` compares the results with the published `axe-core`.
