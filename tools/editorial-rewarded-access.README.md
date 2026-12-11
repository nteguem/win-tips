# WinTips free coupon rewarded access

This rollout uses the existing category rewarded-ad/AdMob SSV service. There is
one server grant for every item in the category, for the selected duration.
An ad callback on the device alone never grants access. No new endpoint, index,
collection, publication or notification is created by the activation command.

## Reviewed source deployment

Follow `AGENTS.md`. Production is `/var/www/wintips/api` on
`root@46.202.159.40`, origin `nteguem/win-tips`, branch `main`.
The existing WinTips PM2 process is `wintips` (ID 1); do not reload the other
applications. As inspected on 11 December 2026, `yarn.lock` has an unrelated
local change. Preserve it. This release does not change dependencies.

Push the reviewed commits to `main`, then use `git pull --ff-only origin main`
in production. Before reload, and before declaring deployment successful, run:

```sh
node tools/wintips-editorial-worker/verify-deployment.cjs --expected-commit <full-reviewed-commit>
```

Require `passed: true` and the exact commit. Never copy source files or weaken
the preflight. Reload only `wintips`, then verify the public API and worker
health without importing or resending editions. Source deployment alone does
not activate a previously absent category gate.

## Explicit activation

Privately set `WINTIPS_GATE_MONGO_URI` to the effective WinTips `MONGO_URI`.
Never print that URI or put it in a command-line argument or receipt. The tool
rejects every database name except `wintips`. Keep plans and receipts outside
the source checkout, with distinct filenames for every command.

```sh
node tools/editorial-rewarded-access.cjs --out /private/path/plan.json

node tools/editorial-rewarded-access.cjs --apply \
  --plan-file /private/path/plan.json --confirm-sha256 <reviewed-planHash> \
  --confirm-free-editorial-gate-mutation --out /private/path/applied.json
```

The default command only reads. Review its category IDs and exact plan hash
before applying. It targets active, unarchived WinTips free editorial sources,
preserves valid existing BO gates, and adds the shared
`rewardedDurationPolicy.LIMITS` policy only where no gate exists:
60 minutes / 2 ads; 1 day / 3; 7 days / 8; 30 days / 15; lifetime / 20.
The BO remains authoritative afterwards. The two public categories inspected
before activation are:

| Source | Category |
| --- | --- |
| `rdj_petit_journal` | `693d4741aacdc474fb9d2675` |
| `rdj_turf_quinte` | `941081a3531835f87636b4e9` |

Apply uses a Mongo transaction and compare-and-set guards. Reapplying the same
reviewed plan is idempotent. A later BO policy/source edit rejects a stale plan.
Rollback uses the same arguments with `--rollback` instead of `--apply`; it
restores the previous null/absent gate without deleting user progress. No users,
subscriptions, paid rights, source content, publication or wheel data changes.

## Client contract and checks

- Existing `POST /api/user/access/category/:id/unlock` with
  `{durationMinutes}` starts/resumes the category nonce.
- Existing `GET /api/user/access/category/:id` returns authoritative progress.
  Both require authentication and use `Cache-Control: private, no-store`.
- Library/feed/edition expose teams, badges, sport and kickoff while locked.
  Picks, raw publisher artwork, source prose and selection previews stay hidden.
  Protected content/analysis routes still reject unauthorized requests.
- Edition `selectionPreviewsAvailable: true` is returned only after access.
  `inlineSelectionsComplete: true` means all structured leaf picks can appear
  inline, including actual ordered racing numbers. Plain articles return false:
  one global full-reader action is needed to retain every pick in their text.
- Reward access retains `gate.state.status`, counts and expiry. An active
  subscriber bypasses free gates with `locked: false, gate: null`; polling
  returns `gated: false, locked: false, state: null`.
- Automatic gated-free push copy and preview also exclude raw pick-bearing
  titles/artwork. Safe fixture badges remain available.
- Existing clients already route locked editions to `/gate-unlock`, read the
  configured offers, authenticate, await SSV and refresh the edition. They keep
  their previous full-screen presentation; their existing reader interstitial
  may still run afterwards. The updated mobile replaces that presentation and
  skips a second ad after rewarded access. Existing public winning-coupon
  marketing routes remain unchanged.

Verify guest, partial reward, complete reward, expiry, another account/category,
subscriber bypass and full plain-text article reading. Live ad availability and
Google's callback delivery still require a real-device check; the automated
tests exercise the existing SSV retry/replay/outage logic with isolated storage.
