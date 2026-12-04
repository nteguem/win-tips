# WinTips notification chain implementation plan

> **For agentic workers:** Execute inline with test-driven development and verification-before-completion. The parent assigned this implementation and subsequently authorized an explicit local commit after independent review and passing final affected tests. Do not push, deploy, send notifications or write to a real database.

**Goal:** Connect the existing Android renderer to versioned API registration, localized actions and consent-aware delivery.

**Architecture:** Port only the old native presentation helpers onto production commit `3de45c289f2864df115f484bd406c7e622fbe3ad`. Preserve existing journal/coupon routes, access decisions, event IDs, ACKs, legacy transport and provider selection. Registration derives account identity from optional verified user auth in this mono-tenant API; ownership changes require the current account.

**Tech stack:** CommonJS, Express, Mongoose, Node test runner; synthetic persistence/transport only.

**Spec:** Parent task `wintips_push_verdict`, implementation instruction 2026-12-04.

## Global constraints

- Capability is numeric 0, 1 or 2. Android 1/2 uses data-only `native_actions_v='1'`; unknown/old/iOS keeps hybrid.
- `extra.button_text`: string or localized `{fr,en}`; selected language, then FR/EN fallback; trim/control cleanup, at most 60 Unicode code points; info has no button.
- Preserve absent consent/capability; `notificationsEnabled=false` is always excluded before sending, including explicit audiences.
- Never trust body user identity; active verified JWT user only. Do not reassign/unlink another account's device.
- No unrelated editorial/payment source changes, publication, sends or DB writes. Local commit authorized by the parent after review.

## Review focus

- Unknown future capability must remain hybrid; malformed registration fails before persistence.
- Missing consent on an older refresh must preserve false.
- Native extras cannot inject protected preview or bypass label validation.
- Account switching requires unlink by the existing owner; guest refresh preserves identity.
- Old hybrid transport and exact journal/coupon/result navigation must remain compatible.

### Task 1: Native transport and presentation

- [x] Write failing tests for Android v1/v2 versus legacy/iOS/unknown, all existing action routes, localized labels, preview allowlist and size fallback.
- [x] Run tests and observe missing native payload failures.
- [x] Port native helper, preview loader, payload builder integration and optional legacy media; add v2 label validation.
- [x] Run new and legacy push tests.

### Task 2: Registration, ownership and consent

- [x] Write failing tests for schema/controller/service persistence, no indexed null player ID, consent preservation, optional verified registration and owner-only mutation.
- [x] Run tests and observe rejected contracts/unsafe mutation failures.
- [x] Integrate optional auth, validated capability, owner checks and allowlisted metadata.
- [x] Add failing transport tests for opt-out explicit/broad audiences and preserve native capability projection; implement filtering before claims/send.

### Task 3: Verification and review evidence

Parent scope clarification: port the already developed `/coupons/:id/preview`
and `/coupons/winning/:ticketId` needed by current notification clicks. Preserve
strict verified-win publication and normal VIP content rights. Port the strict
tier parser guard because the legacy reader otherwise exposes all tiers when
`isVip` is missing. Existing editorial routes already match the mobile paths.

- [x] Run affected Node suites and full available Node suite with synthetic model/provider seams.
- [x] Check JavaScript syntax, `git diff --check`, scope and changed files.
- [x] Record commands/counts/limitations; independent review and parent manual review cleared blocking findings, then parent authorized the local commit.
