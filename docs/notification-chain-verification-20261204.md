# WinTips notification chain — local verification

Base: production commit `3de45c289f2864df115f484bd406c7e622fbe3ad`.
Worktree: `C:/DEV/ROLAND/tipsters/_worktrees/wintips-notification-chain-20261204`.

This change connects existing Android notifications to the API. Numeric
capabilities 1/2 select native data-only wire version 1. Capability 2 receives
validated localized `extra.button_text` as `native_button_label`; old, unknown
and iOS clients retain hybrid transport. Labels share the common API's Unicode
sanitization and 60-code-point limit. Business actions take precedence over
native presentation hints, and fallback actions are canonicalized for Flutter.
Localized `button_text` is also normalized to a selected string for legacy,
v1 and v2 Flutter getters. WinTips journal hints use `view_editorial_feed` plus
camel-case `categoryId`/`editionDate`, or `view_editorial` plus a valid `itemId`
and calendar date. Edition-ID-only hints cannot resolve that reader and get no
CTA. Existing production editorial actions are preserved.

Registration uses optional verified active-user authentication in the fixed
deployment database, preserves omitted consent/capability, omits indexed null
OneSignal identifiers and protects ownership/token alias changes. Guest refresh
cannot rotate another account's endpoint. Account changes require owner logout;
conditional updates/saves reject concurrent ownership changes. Public register
responses redact FCM token/source/timestamp, and guest responses additionally
redact account and legacy push identifiers. Mobile `Device.fromJson` requires
neither provider identifier nor token metadata; its user identifier is nullable.

Every push audience excludes stored opt-outs before delivery claims, including
explicit recipients. Existing event identity, ACK binding, provider routing,
deduplication and retry rules remain in place. Optional previews contain only
public fixtures/media, never protected selections or odds.

Current mobile coupon notification clicks also need the previously developed
`GET /api/user/coupons/:id/preview` and
`GET /api/user/coupons/winning/:ticketId`. Preview is public navigation metadata;
normal VIP reading retains category entitlement checks. Public result reading
requires a fresh visible winning ticket, active category, all winning legs,
valid past kickoff dates and finite winning odds. It does not grant access to
other content. The normal catalogue now defaults an omitted tier to free and
rejects malformed tiers. Existing editorial feed/library/edition/analysis routes
already match the mobile journal paths and were preserved.

## Evidence

All tests use synthetic storage/provider seams. Express route checks use local
ephemeral listeners. No real database, Firebase provider or recipient is used.

- Baseline affected push/controller/ACK suites: 40 passed, 0 failed.
- Initial new contracts: 24 tests, 19 expected failures before implementation;
  legacy compatibility cases already passed. Transport RED: 2 expected failures.
- Additional RED runs covered token rotation/injection, label/JWT contracts,
  account/endpoint redaction, native versus Flutter actions and save races.
- Endpoint and compatibility checkpoint: 125 passed, 0 failed.
- Final identity/native/controller/ACK checkpoint after review fixes:
  **48 passed, 0 failed**, `notification-review-final.log`.
- Full available Node suite (67 files): **1,094 tests; 1,088 passed,
  5 failed, 1 optional isolated-Mongo test skipped**. Four failures were a closed
  legacy-bridge test harness missing the new real tier-parser dependency; that
  harness is updated. The fifth was the isolated deployment fixture's exact-pin
  check under heavy machine load; its unchanged source passed the serial rerun.
- Final serial verification after fixes and localized `button_text` handling:
  **164 passed, 0 failed, 0 skipped**, `notification-chain-verified.log`. This
  includes both previously failing suites plus all affected native/legacy push,
  identity/consent/controller/ACK, public coupon/verified-result and editorial
  notification suites. The parent requested this focused rerun instead of
  repeating all 1,094 tests after the fixture and label-only changes.
- After the final WinTips-specific journal fallback correction (two expected
  RED failures first), affected native/device/transport/coupon/result/tier/
  editorial-notification suites passed **125/125**, 0 skipped, in
  `notification-journal-final.log`. Counts overlap the preceding checkpoints.
- CommonJS syntax parsed for all 29 changed/new JavaScript files at the first
  syntax checkpoint; `git diff --check` passed. A final syntax/diff check is
  completed before the reviewed local commit.

Run from this worktree in PowerShell:

```powershell
$env:NODE_PATH='C:/DEV/ROLAND/tipsters/bigwin/api/node_modules'
$nodeSuites=Get-ChildItem -LiteralPath tests -Filter '*.node-test.cjs' |
  Select-Object -ExpandProperty FullName
node --test --test-concurrency=1 $nodeSuites
git diff --check
```

Final focused command:

```powershell
node --test --test-concurrency=1 tests/editorial-deployment.node-test.cjs tests/editorial-legacy-bridge.node-test.cjs tests/native-notification-actions.node-test.cjs tests/device-notification-chain.node-test.cjs tests/push-transport.node-test.cjs tests/device-controller.node-test.cjs tests/device-ack-binding.node-test.cjs tests/push-native-tag.node-test.cjs tests/push-legacy-bridge.node-test.cjs tests/coupon-notification-target.node-test.cjs tests/public-winning-coupon.node-test.cjs tests/coupon-tier-access.node-test.cjs tests/editorial-notifications.node-test.cjs
```

The `NODE_PATH` reuses existing dependencies; no install or lockfile change was
needed. Logs are local ignored artifacts. Test phases overlap and their counts
must not be added together. No build, push, deployment, live notification or real
database write was performed. The reviewed source is committed locally only;
publication and deployment belong to the parent task.
