# Releasing to npm

Pushing a `v*` tag runs [`.github/workflows/release.yml`](../.github/workflows/release.yml), which tests, builds, and publishes the package to npm.

The workflow uses [npm trusted publishing](https://docs.npmjs.com/trusted-publishers) (OIDC). GitHub Actions trades a short-lived identity token for a one-time publish credential, so the repository stores no `NPM_TOKEN` secret. npm attaches [provenance](https://docs.npmjs.com/generating-provenance-statements) automatically, because the repository and the package are both public.

## One-time setup

### 1. Add the trusted publisher on npmjs.com

Open **npmjs.com → mcp-accessibility-scanner → Settings → Trusted publishing** and add a GitHub Actions publisher:

| Field | Value |
| --- | --- |
| Organization or user | `JustasMonkev` |
| Repository | `mcp-accessibility-scanner` |
| Workflow filename | `release.yml` |
| Environment name | `npm` |
| Allowed actions | enable `npm publish` |

All fields are case-sensitive, and npm does not check them when you save. A mistake shows up only as a failed publish.

- **Allowed actions:** `npm stage publish` is always allowed, but `npm publish` must be enabled explicitly. If it is off, the publish step fails with an authorization error. To make every release wait for a maintainer's 2FA approval instead, see [Staged publishing](#staged-publishing-optional).
- **2-day window:** a new trusted publisher configuration expires if it has not completed a successful publish within 2 days. An expired configuration cannot be used or edited. Delete it, create a new one, and release within 2 days. Add the publisher shortly before the first tagged release.
- **`repository.url`:** `repository.url` in `package.json` must match this GitHub repository exactly. It already does. Forks must change it to their own repository.

### 2. Create the `npm` environment on GitHub (optional protection)

The publish job runs in the `npm` [deployment environment](https://docs.github.com/actions/deployment/targeting-different-environments/using-environments-for-deployment). GitHub creates the environment on the first run if it does not exist. In **Settings → Environments → npm** you can add:

- **Deployment tags:** allow only tags matching `v*`.
- **Required reviewers:** a person must approve each publish before it runs.

The trusted publisher above names this environment, so npm rejects publish tokens from any other job or environment.

### 3. Lock down token publishing

After the first successful trusted publish, open **Settings → Publishing access** on npmjs.com. Select **Require two-factor authentication and disallow tokens**. Trusted publishing keeps working, and a leaked classic or granular token can no longer publish. Revoke any old automation tokens that were used for publishing.

## Cutting a release

1. Open a pull request that bumps the version:

   ```bash
   npm version 4.0.1 --no-git-tag-version   # updates package.json; bun.lock does not record the version
   ```

   Also set `version` and `packages[0].version` in `server.json` to the same version. That file is the MCP Registry entry.

2. Merge the pull request into `main` after CI passes.

3. Tag the merge commit on `main` and push the tag:

   ```bash
   git fetch origin main
   git tag v4.0.1 origin/main
   git push origin v4.0.1
   ```

4. Follow the **Release** run under the repository's Actions tab. When it finishes, check the version and the provenance badge on npmjs.com:

   ```bash
   npm view mcp-accessibility-scanner version
   npm audit signatures   # run in a project that depends on the package
   ```

### How the workflow runs

The workflow has two jobs:

1. **build** runs every check below, installs dependencies, runs the tests, and packs the tarball. It has read-only repository access and cannot mint the npm publish credential, so a compromised dependency install script or test cannot publish.
2. **publish** runs in the `npm` environment and is the only job with `id-token: write`. It downloads the tarball from **build**, checks the dist-tag again, and publishes that tarball. It does not install dependencies or run repository code. If the environment requires reviewers, approval is requested after the tests pass.

### What the workflow checks before publishing

- The tag points at a commit already on `main`.
- The tag equals `v` + `package.json` `version`. Pushing `v4.0.1` while `package.json` says `4.0.0` fails.
- `server.json` `version` and every `packages[].version` equal that version too, so the MCP Registry entry cannot drift from npm.
- That version is not yet on npm, and it is newer than the version the target dist-tag (`latest` or `next`) points at. Publishing passes `--tag` explicitly, which skips npm's own lower-version check, so without this an older tag would move `latest` or `next` backward.
- `bun install --frozen-lockfile` passes, so the installed dependencies are the ones `bun.lock` records. Any dependency install script not approved in `trustedDependencies` fails the release, and so does a trusted dependency locked at a version without a recorded review (see below).
- Lint, typecheck, unit tests, and a clean build pass. `npm pack` lists the tarball contents in the log.
- The packed tarball installs with npm 12 in an empty project and the installed CLI prints its version, so a dependency source that npm 12 refuses stops the release before upload.

Releases run one at a time. Tags pushed while a release is running, or waiting for environment approval, queue up instead of replacing each other. GitHub does not guarantee the queue order, so if a newer tag happens to run first, the older one fails the dist-tag check rather than moving `latest` backward. Push one release tag at a time and wait for it to finish.

### Prereleases

A version with a prerelease suffix, such as `4.1.0-beta.1` tagged `v4.1.0-beta.1`, is published under the `next` dist-tag. `latest` keeps pointing at the last stable release. Users install a prerelease with `npm install mcp-accessibility-scanner@next`.

### Re-running a failed release

If the run fails before the publish step, fix the problem on `main`, then move the tag to the fixed commit:

```bash
git fetch origin main                  # pick up the merged fix
git push origin :refs/tags/v4.0.1      # delete the remote tag
git tag -f v4.0.1 origin/main
git push origin v4.0.1
```

Deleting the tag also fires the workflow, but the job skips tag deletions, so only the recreated tag publishes.

If the publish step itself succeeded, the version is final. npm never allows republishing a version, even after unpublishing it. Release a new patch version instead.

## Install rules that affect this package

Bun installs this repository's dependencies from `bun.lock`, the only lockfile. npm still packs and publishes the release, and users install the package with npm, where npm 12 changed several install defaults ([GitHub changelog](https://github.blog/changelog/2026-06-09-upcoming-breaking-changes-for-npm-v12/)). The release job pins npm 12.2.0.

### Dependency install scripts are opt-in (`trustedDependencies`)

Bun runs a dependency's `preinstall`, `install`, or `postinstall` script, or an implicit `node-gyp` build, only when `trustedDependencies` in `package.json` names the package. This repository trusts none:

```json
"trustedDependencies": []
```

Keep the empty list: without the field, Bun runs the install scripts of a built-in list of popular packages. No installed dependency has an install script today; `fsevents` ships a prebuilt binary.

Bun skips an untrusted install script without failing the install, so a native build can go missing unnoticed. `bun run test:scripts` therefore fails when an installed dependency has an install script that `trustedDependencies` does not name. To review and record a decision:

```bash
bun pm untrusted          # list the install scripts Bun skipped
bun pm trust <pkg>        # run the script and add the package to trustedDependencies
```

`bun pm trust` rewrites `package.json` with two-space indentation; restore the tabs, or add the name to `trustedDependencies` by hand and run `bun install`. Commit the resulting `package.json` and `bun.lock` changes.

`trustedDependencies` names a package, not a version, so on its own an approval would carry over to every later version. Record each reviewed version as `name@version` in `reviewedInstallScripts` in `scripts/bunLock.mjs`. `scripts/check-trusted-dependencies.mjs` reads only `package.json` and `bun.lock` and fails when a trusted package is locked at a version that is not listed. CI, the release build and the Docker build run it before `bun install`, so an updated dependency cannot run a new install script until someone reviews it and adds the new version. `bun run test:scripts` runs the same check. A local `bun install` does not run it first.

The check inspects the dependencies installed on the machine that runs it, so it covers Linux x64 in CI and in the release build. An install script in a dependency that only installs on Windows or macOS is skipped by Bun there without a report.

### What it means for users

`trustedDependencies` in this package's own `package.json` applies only inside this repository. When users install the package, their package manager does not read it. No runtime dependency has an install script, so users need no flag. `fsevents` comes only from development dependencies. Adding a runtime dependency with an install script would break installs on npm 12, so avoid it.

### Git and remote-URL dependencies are blocked

`allow-git` and `allow-remote` now default to `none`. All dependencies of this package come from the npm registry, so nothing changes here. Keep it that way, because a git or tarball-URL dependency would make the package fail to install for npm 12 users. Bun installs such dependencies without complaint, so the release build installs the packed tarball with npm 12 before uploading it.

### Version requirements

npm 12 requires Node.js `^22.22.2 || ^24.15.0 || >=26.0.0`, and trusted publishing requires npm 11.5.1 or newer. The release job selects Node.js `^24.15.0 || >=26.0.0` and installs npm 12.2.0. It installs dependencies and runs the package scripts with the Bun version that `packageManager` in `package.json` names.

## Staged publishing (optional)

For a human 2FA approval on every release, change only the last line of the **Publish to npm** step in `release.yml` from `npm publish "${TARBALLS[0]}" --tag "$DIST_TAG"` to:

```bash
npm stage publish "${TARBALLS[0]}" --tag "$DIST_TAG"
```

Keep the dist-tag check that comes before it in the same step.

Then restrict the trusted publisher to `npm stage publish` only. npm fixes a connection's required fields once it is created, and may not let you change its allowed actions in place either. If the settings page does not offer to turn off `npm publish`, delete the connection and add a new one with the same values from [step 1](#1-add-the-trusted-publisher-on-npmjscom), leaving `npm publish` disabled. The new connection gets its own 2-day window, so release within 2 days of recreating it. CI uploads the version in a non-public state, and a maintainer makes it public with `npm stage approve <stage-id>`, which requires 2FA. `npm stage reject <stage-id>` discards it.

The workflow's dist-tag check runs when a version is staged, not when it is approved. If more than one version is staged at once, approving them out of order can still move `latest` or `next` backward. Before each approval, run `npm view mcp-accessibility-scanner dist-tags`, approve staged versions in increasing version order, and reject any staged version that is not newer than the dist-tag it targets.

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| `Tag vX does not match package.json version` | Bump `package.json` on `main` first, or tag the right version. |
| `server.json versions (...) must all equal X` | Set `version` and `packages[].version` in `server.json` to the release version in the version-bump pull request. |
| `... is already on npm` | That version was already published. Bump to a new version. |
| `... is not newer than the current latest` (or `next`) | The tag is older than what that dist-tag already points at. Bump to a higher version. To publish a backport to an older release line, publish it by hand with a separate dist-tag, for example `npm publish --tag v3-latest`. |
| `is not on main` | The tag points at a branch commit. Tag the merge commit on `main`. |
| `lockfile had changes, but lockfile is frozen` | `package.json` and `bun.lock` disagree. Run `bun install` with the Bun version in `packageManager`, review the `bun.lock` change and commit it. |
| A dependency install script is reported as untrusted | A dependency's install script is new. Review it, then run `bun pm trust <pkg>`, add its `name@version` to `reviewedInstallScripts` in `scripts/bunLock.mjs`, and commit. |
| A trusted dependency version has no recorded review | A trusted dependency was updated. Review the new version's install script, then add its `name@version` to `reviewedInstallScripts` in `scripts/bunLock.mjs`. |
| `EALLOWGIT` or `EALLOWREMOTE` when installing the packed tarball | A runtime dependency comes from a Git or tarball URL, which npm 12 refuses. Use a registry version. |
| `Could not read the current latest dist-tag` (or `next`) | The registry lookup failed, so the release stops instead of skipping the downgrade check. Re-run the job once npm is reachable. |
| `E404`/`ENEEDAUTH`/`403` on publish | The trusted publisher is missing, expired, or mismatched. Check the owner, repository, `release.yml`, the `npm` environment, and that `npm publish` is allowed. |
| Publish succeeds without provenance | Provenance is generated only when both the repository and the package are public. |
