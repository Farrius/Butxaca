# Deploying Butxaca

Two copies of the web app, both on GitHub Pages:

| | URL | Data |
|---|---|---|
| **Production** | https://farrius.github.io/Butxaca/ | your real expenses |
| **Staging** | https://farrius.github.io/Butxaca/staging/ | separate test data (orange striped bar) |

## How a change goes live

1. **Open a PR.** The *Checks* workflow runs the tests and the single-file build.
2. **Merge it.** The *Deploy* workflow tests again and publishes the new version to **staging**.
3. **Test staging** on your phone or laptop. It never touches your real expenses and has no offline cache, so a refresh always shows the latest build.
4. **Approve.** GitHub asks you to review the `production` deployment (email/notification, or *Actions → Deploy → Review deployments*, also in the GitHub mobile app). Click **Approve and deploy** and the exact files you tested are copied to production.
   Changed your mind? **Reject**: production stays as it was. Merging a newer PR also replaces a run that is still waiting.

To undo a release: revert the PR, merge, approve.

## How it works

GitHub Pages serves one site per repository, so the `gh-pages` branch holds both copies: production at the root, staging in `/staging`. Each deploy updates that branch and publishes it (Pages setting: *Source: GitHub Actions*). Each copy has a `BUILD` file with the commit it was built from.

The app detects `/staging/` in its address (`src/renderer/data/env.js`) and then:

- stores data under `butxaca-staging.*` instead of `butxaca.*` (both copies share the `farrius.github.io` address, and browsers keep data per address),
- skips the offline service worker, and production's service worker ignores `/staging/`,
- shows a striped "STAGING · test data only" bar.

## One-time setup

**Settings → Environments → New environment** named `production` → tick **Required reviewers** → add yourself → **Save protection rules**.

If that is missing, the *Deploy* workflow stops after staging with an error instead of publishing to production on its own.
