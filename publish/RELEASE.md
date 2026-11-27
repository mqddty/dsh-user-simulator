# Release checklist — dsh-user-simulator

Written for the maintainer. Steps 0–2 are offline; 3–5 need network and
publishing credentials.

---

## 0. Identity fields

`package.json` ships with `"author": "mqddty"` (same holder as `LICENSE`) and
the repository links pointing at `github.com/mqddty/dsh-user-simulator`. If the
account changes, update `author`, `repository`, `homepage`, `bugs`, `LICENSE`
and `publish/market-entry.json` together.

## 1. Pre-flight (offline)

```bash
node --check lib/index.js
node --check lib/style.js && node --check lib/prompt.js
node --check lib/parse.js && node --check lib/history.js
npm test                      # expect: tests 67, pass 67, fail 0
npm pack --dry-run            # expect 14 files, ~34 kB
```

The tarball must contain exactly:

```
package.json  README.md  README.zh.md  CHANGELOG.md  LICENSE
cordis.patch.yml  icon.svg
lib/{index,style,prompt,parse,history}.js
locale/{en,zh}.json
```

Fix the `files` array rather than adding a `.npmignore`.

## 2. Bump policy

- `0.x.y` — fixes to parsing, evidence budgets, prompts, filters.
- `0.x.0` — new tool parameters, changed result fields, changed defaults.
- `1.0.0` — after the tool contract survives a full DSH minor cycle.

Update `CHANGELOG.md` in the same commit as the version bump.

## 3. Publish to npm

npm now requires **two-factor authentication for publishing**. Two ways to
satisfy it:

**(a) Account 2FA + one-time password.** Enable 2FA (Account → Two-Factor
Authentication → Security key, which on Windows is Windows Hello / PIN), choose
*Authorization and writes*, then:

```bash
npm login
npm publish --access public     # prompts: Enter OTP:
```

**(b) Granular access token that bypasses 2FA** — the route that works when
Windows Hello cannot store a passkey:

1. npmjs.com → Access Tokens → Generate New Token → **Granular Access Token**
2. Name it, expire in 7 days, **Read and write**, **All packages**, and tick
   **Bypass 2FA**
3. Copy the `npm_…` value once, then publish without persisting it:

```bash
npm publish --access public --//registry.npmjs.org/:_authToken=npm_xxx
```

**Never** commit the token, and delete it on npmjs.com as soon as the release is
out — it can publish anything you own.

### What a first publish actually looks like

A brand-new package name is reserved with a **Temporary Holding Version**
(`0.0.0-stage`) while the real version goes through npm's supply-chain review.
The registry then reports `dist-tags.latest = 0.0.0-stage` until approval lands.
In practice this took ~7 minutes; check:

```bash
npm view dsh-user-simulator version
```

If a *Staged Packages* entry appears at
`npmjs.com/settings/<user>/staged`, approve it there.

## 4. Source hosting

GitHub is not always reachable from mainland China. Options, in order of
robustness:

- **Gitee** — create the repo, use *Upload files*, drag the **contents** of the
  package directory (show hidden items first so `.gitignore` is included; do not
  drag the outer folder). Then point `repository`/`homepage`/`bugs` and the
  market `owner`/`url`/`page` at the Gitee URL.
- **GitHub** — same drag-and-drop on `github.com/new` once the network allows it.
- **git** — `git init -b main && git add -A && git commit -m "feat: …"`, then
  `git remote add origin … && git push -u origin main && git tag v0.3.0 && git push --tags`.

## 5. Market submission

`publish/market-entry.json` is a complete `Registry` document matching the rules
the live catalog enforces (`page`, a real category id such as `tools`,
`install` without a version suffix, `added`). Validate before submitting:

```bash
# in a checkout of the market package
npm run validate:registry      # node scripts/validate-registry.mjs
```

Expected: `registry ok ✓` and exit 0.

## 6. Post-publish smoke test

Install the published tarball into a scratch profile:

```bash
dsh plugin --profile scratch add dsh-user-simulator@0.3.0
```

Confirm:

1. The plugin row shows「对话模拟」/ "Conversation simulation" with the icon.
2. `simulate_user_reply` returns candidates plus a `disclaimer`.
3. `user_style_profile` takes no arguments, returns statistics, and still works
   with the provider unavailable (it never calls a model).
4. A profile with no history returns `insufficient: true`.
5. Pasted terminal logs are excluded and counted in `evidence.degraded`.
6. Removing the bundle leaves no row behind.

## 7. Known operational caveats

- A shipped change to `lib/*.js` reaches a running host only after the plugin is
  reloaded (`remove` + `add`, or a restart). Editing a linked directory alone
  does not swap the loaded module.
- pnpm's minimum-release-age policy can refuse a just-published version; the
  plugin manager adds a `minimumReleaseAgeExclude` entry to the profile's
  `pnpm-workspace.yaml` when that happens. Harmless, but it edits that file.
- **Switching a `link:` install to the registry install wipes the linked
  directory.** Reproduced twice on this machine: `plugin_manager` `remove_bundle`
  on a `link:<path>` dependency empties `<path>` (the package itself survives
  only if it was never the link target). The first time it cost `lib/`, `test/`,
  `publish/` and `package.json` — recovered from the published tarball, with the
  suite and publish materials rebuilt; the second time a backup restored it in
  seconds.

  **Before switching install modes, copy the package directory somewhere else**,
  and prefer keeping the working copy under version control (Gitee/GitHub) so a
  wipe is a `git checkout` away instead of a reconstruction.
