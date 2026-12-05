# Bill Splitter tests

Current feature-by-feature manual steps, expected results, multi-account fixtures,
mobile checks and automation mapping: [full acceptance plan](../docs/full-test-plan.md)
(baseline `2558b61`, November 16, 2026). Counts in the dated sections below are
historical evidence, not the current suite total. The November 16 full run passed
366 local tests and 82 PostgreSQL/API tests. See the [current results and remaining
device checks](../docs/review/full-acceptance-2026-11-16.md).

`npm test` runs every `tests/*.test.mjs` except PostgreSQL suites (files that read
`TEST_DATABASE_URL`, run by `npm run test:api`) and the
archived Firestore suites, so new test files are included automatically.

Run commands from the repository directory with Node 22+. Calculation suites use
the application modules and the archived CSSE280 script with lightweight stubs
or isolated storage. Run `npm ci` first for the IndexedDB and ZIP test
dependencies. Local suites need no login, emulator or network service.

## Browser end-to-end suite

`npm run test:e2e` starts the real server against the `_test` database from
`.env.test` (or `E2E_DATABASE_URL`) and drives Chromium with Playwright through
registration, ledger and member creation, expense entry, invitation claim and
approval, repayment, account settings (desktop and a Pixel 7 viewport), and axe
accessibility checks of the main views in light and dark themes. Specs live in
`tests/e2e/`. CI runs them after the API suite.

## Current PostgreSQL API suite

Run `npm ci`. Set `TEST_DATABASE_URL` in ignored `.env.test` to a dedicated,
local database ending in `_test`, then run `npm run test:api`. The suite migrates
and **truncates fixture tables** in that database. Non-loopback hosts and other
database names are rejected. Always use a disposable test database.

The API tests use real PostgreSQL transactions through Fastify request injection
and a loopback HTTP listener with independent session cookies.
Files run sequentially because both reset the same fixture database. Coverage:
registration, session revocation, CSRF, request limits, authenticated ownership,
invitation approval, payer restrictions, concurrent idempotent writes, overpayment
races, reversals, private receipts, recurring duplicate prevention and persistence
across server instances, three-account consistency, competing claims, all mutation
commands against outsiders, currency isolation, input rollback, receipt boundaries,
and recurring lifecycle/races. They also cover bilateral settlement approval and
reversal, guest link expiry and revocation, and foreign-currency backup restoration.
No Firebase credentials are needed. Browser evidence
is documented in [the acceptance review](../docs/review/full-acceptance-2026-10-30.md).

## Calculation and storage suites

```powershell
node tests/bill-calculations.test.mjs
node tests/ledger-core.test.mjs
node tests/i18n.test.mjs
node tests/expense-search.test.mjs
node tests/expense-features.test.mjs
node tests/expense-features-store.test.mjs
node tests/invitation-navigation.test.mjs
node tests/api-client.test.mjs
node tests/auto-sync.test.mjs
node tests/expense-drafts.test.mjs
node tests/ledger-export.test.mjs
node tests/settlement-plans.test.mjs
node tests/reliability.test.mjs
```

All 202 local tests pass across thirteen suites. The API-client suite uses
controlled fetch failures against the shipped client module; it is not a live
network test. The PostgreSQL suite and browser review provide that separate layer.

| Suite                             | Cases | Coverage                                                                                                                                                                                                      |
| --------------------------------- | ----: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bill-calculations.test.mjs`      |    65 | Original create/edit handlers, exact cents, percentage rounding, draft preservation, UTC grouping/filtering and daylight-saving boundaries                                                                    |
| `ledger-core.test.mjs`            |    42 | Shared-ledger shares and balances, exact-amount splits and total validation, partial repayments and reversals, invitations/identity approval, isolated storage, settlement text, dates and participant limits |
| `i18n.test.mjs`                   |     7 | Remembered language, unavailable storage, literal user content, calendar dates, translated errors and statements, message coverage                                                                            |
| `expense-search.test.mjs`         |     4 | Chinese text composition, native search clearing, and input events                                                                                                                                            |
| `expense-features.test.mjs`       |    24 | Item totals and rounding, receipts, recurrence dates, month ends, leap years, consumed occurrences                                                                                                            |
| `expense-features-store.test.mjs` |    14 | Template lifecycle, due dates, atomic duplicate rejection, metadata persistence, cloud adapter document assembly and shared ledger timezone                                                                   |
| `invitation-navigation.test.mjs`  |     9 | Actual app refresh/language handlers, stale repayment recovery, revision updates, stale responses, search/save deferral and dialog updates                                                                    |
| `api-client.test.mjs`             |     7 | Offline/503/lost-response retry keys, rejected inputs, expired login, concurrent duplicates and LAN HTTP IDs                                                                                                  |
| `auto-sync.test.mjs`              |     5 | Single-flight scheduling, hidden pages, network backoff/recovery, expired session and page lifecycle                                                                                                          |
| `expense-drafts.test.mjs`         |    15 | Incomplete inputs and attachment recovery, editor scope isolation, competing tabs, queued writes, quota errors, persistent retry keys, correction conflicts and percentage completion                         |
| `ledger-export.test.mjs`          |     3 | Stable format and cents, private-field exclusion, CSV quoting/formulas, historical attachments and independently decoded ZIP                                                                                  |
| `settlement-plans.test.mjs`       |     2 | Oldest-first payment allocation without mutual debt netting, grouped transfers and combined expense filters                                                                                                   |
| `reliability.test.mjs`            |     5 | Stale payment rejection, source-specific template draft keys, large backups, upload ownership/cleanup/expiry and invalid attachments                                                                          |

The four added HTTP scenarios cover archive permissions and all blocked write
commands, archive/write races and recurring restoration, authenticated ZIP export
with historical receipts, and an uncertain submission retried from a new session.
See [browser verification and limits](../docs/review/drafts-export-2026-11-02.md).

The original bill flow divides among selected debtors, excluding the payer. The
new shared-ledger flow explicitly selects participants and allows the payer to
share the expense. Both accept monetary inputs with at most two decimal places.
Percentage totals must be greater than 0 and at most 100; largest remainders
allocate rounding cents, with participant order breaking ties. The payer covers
the unassigned portion. Original metadata-only edits preserve stored shares.

Original bill dates use UTC-midnight timestamps. New ledger dates use validated
`YYYY-MM-DD` strings, checked as UTC calendar days to avoid timezone shifts.
These suites establish client behavior, not production permissions.

## Historical Firestore emulator suites

These cover retained Firebase source, not the active Node/PostgreSQL API.

Install Firebase CLI and a compatible Java runtime. The local test configuration
binds Firestore to `127.0.0.1:8280`. Run the suites separately:

```powershell
firebase emulators:exec --only firestore --project demo-bill-splitter-permissions --config firebase.test.json "node tests/firestore-rules.test.mjs"
firebase emulators:exec --only firestore --project demo-bill-splitter-ledgers --config firebase.test.json "node tests/ledger-rules.test.mjs"
```

The CLI supplies `FIRESTORE_EMULATOR_HOST` to each test process. When attaching to
an already running emulator, explicitly use its port:

```powershell
$env:FIRESTORE_EMULATOR_HOST = '127.0.0.1:8281'
node tests/ledger-rules.test.mjs
node tests/firestore-rules.test.mjs
```

Without that environment variable, the legacy suite defaults to port **8280** and
the shared-ledger suite defaults to **8281**. Their project IDs are fixed in the
tests regardless of the shell's Firebase project selection.

On this workstation, JDK 23 can be selected if the terminal still resolves Java 8:

```powershell
$env:JAVA_HOME = 'C:\Program Files\Java\jdk-23'
$env:Path = "$env:JAVA_HOME\bin;$env:Path"
```

| Suite                      | Cases | Fixed emulator project           |
| -------------------------- | ----: | -------------------------------- |
| `firestore-rules.test.mjs` |    32 | `demo-bill-splitter-permissions` |
| `ledger-rules.test.mjs`    |    44 | `demo-bill-splitter-ledgers`     |

Each suite loads the repository's `firestore.rules`, clears only its fixed
emulator project's data, and seeds synthetic fixtures. Non-loopback addresses
are rejected. Do not run concurrent copies against the same project. Fixture
seeding uses an emulator-only administrative token; access assertions use test
user tokens or no token. Production credentials and data are not used.

## Historical Firestore permission boundaries

| Resource                                   | Access and writes                                                                                                                 |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `users/{uid}`                              | Signed-in directory reads; only the profile owner can write known fields                                                          |
| `bills/{id}`                               | Original payer or listed debtor can read; only the original payer can update and confirm repayment                                |
| `ledgers/{id}`                             | Non-anonymous authenticated members can read; owner creates and grants membership through atomic invitation approval              |
| Ledger `members`                           | Ledger members can read; owner adds temporary identities and approves account binding                                             |
| Ledger `expenses`                          | Ledger members can read; owner can record for any member, other bound members only as themselves                                  |
| Ledger `templates`, `templateDetails`      | Members read; creator or owner manages; an ordinary member records themselves as payer                                            |
| Ledger `occurrences`                       | Creator or owner skips or atomically posts a due occurrence; entries cannot be reused                                             |
| Ledger `expenseDetails`, `expenseReceipts` | Members read; written atomically with the associated expense and immutable afterward                                              |
| Ledger `payments`                          | Ledger members can read; recipient or owner confirms/reverses with matching expense balance updates                               |
| `invites/{token}` and `claims`             | Limited invitation preview for an authenticated token holder while open; claimants submit only their own identity; owner approves |

Deletes and unspecified collection access are denied. Shared expenses require
1–8 distinct participants from the same ledger, integer nonnegative shares whose
sum does not exceed the positive expense amount, and a valid ledger payer. Eight
participants keep rule document lookups within Firestore's per-operation limit,
including a payer who is not sharing the cost; ledger member count is unrestricted.

Repayment journal entries and aggregate balances must change atomically. Tests
cover forged or reused entries, overpayment, competing receipts, duplicate
reversal, immutable expense fields, and incomplete identity approval. Approval
must update the invitation, claim, member binding, and ledger membership together.
Display names alone never grant ledger access.

Legacy rules retain their existing directory visibility: signed-in users can read
profile email and phone fields. They validate bill schema and ownership, but do
not enforce the complete split arithmetic. Shared-ledger rules enforce share
bounds and sums; calculation policy and full calendar-date validity remain client
checks (rules validate the date string shape).

Recurring/itemized coverage includes 8 items with 8 participants and 3 receipts,
immutable detail records, creator/owner authorization, and atomic occurrence
backlinks. Rules validate item shape, participant scope and total; exact per-item
rounding remains client calculation policy. Detail and receipt documents are
separate from financial records to stay within Firestore rule evaluation limits.

The cloud adapter has not been exercised here with live accounts. Existing
production documents have not been migrated. Tests and local preview **do not
deploy rules**; the new shared-ledger rules remain undeployed.

## Browser review

Start `node scripts/preview.mjs` and open
`http://127.0.0.1:2801/app.html?demo=1`. Review desktop and narrow mobile layouts,
expense entry, ledger/member creation, invitation claim/approval, partial receipt
and reversal, and statement copy/download. Check that an empty expense search
offers a clear-filter action, and that saving an expense preserves its filters while switching ledgers clears them. Demo changes stay in this browser's
local storage. Use a different preview port for disposable review data so that
the main demo remains clean. Browser checks complement the suites; they do not
constitute a live cloud rollout.

For the current authenticated three-account browser review, see
[the acceptance report](../docs/review/full-acceptance-2026-10-30.md). It uses the
real Node/PostgreSQL backend and a dedicated disposable database, not demo mode.
Start it only after API tests finish; those tests truncate fixture tables.

## Expense correction and attachment follow-up

The 24 HTTP scenarios include correction authorization, before/after snapshots,
version conflicts, idempotent retries, paid-expense financial locks, reversal then
correction, immutable private attachment history, forged receipt references and
legacy history with unknown actors. The local suite additionally verifies original
image bytes, picker size/type rejection and filename/URL safety. See
[the browser review](../docs/review/expense-history-2026-10-31.md).

## November 6 completion

Run `node tests/settlement-plans.test.mjs` and `node tests/reliability.test.mjs` (also included in `npm test`). Current
API coverage includes batch allocation/version checks/idempotency/reversal,
member deactivation and template guards, invitation rejection/revocation,
calendar time zones, private backup round trips, and one-time recovery codes.
The complete checklist is in `docs/review/flow-completion-2026-11-06.md`.

November 7 adds an HTTP round trip of 24 × 2 MiB receipts (including history), sent as a chunked binary stream. Restoration checks every file, all balances, idempotency, original-ledger isolation and unauthorized access. Single-payment conflicts test recipient, version and outstanding balance independently.

November 7 entry follow-up adds `tests/entry-context.test.mjs` for continuation context,
unique/ambiguous member matching, explicit item membership and automatic percentages.
Navigation coverage also checks that collapsing filters preserves member/date conditions.
Browser scenarios and limitations: `docs/review/entry-flow-2026-11-07.md`.

The participant-group follow-up adds six local scenarios in `participant-groups.test.mjs`
and two authenticated API scenarios: atomic mixed-name batches, stale name reviews,
idempotent retries, shared group permissions/version conflicts, inactive/removed members,
and backup restoration. Use the isolated regression schema for API runs while phone
preview is running. See `docs/review/participant-groups-2026-11-07.md`.

The retry/editor follow-up adds real DOM regression coverage via jsdom in
`editor-recovery.test.mjs`: manual totals, pending item participants, existing
group drafts, concurrent edits/deletion and inactive-member retention. Payment
dialog tests exercise the actual API client after a lost successful response.
The three-account PostgreSQL scenarios inject offline/lost/truncated/5xx responses
and verify one journal entry after retries and tab reload. Current totals: 223
local tests and 56 API tests. See
`docs/review/retry-and-editor-recovery-2026-11-07.md` for scope and limitations.

November 9 expands recovery coverage to 232 local / 57 API tests: reverting an
old group name after conflict cannot adopt a newer version; full-payment retries
remain reachable from expense details after reload; item-only mode conversions
keep totals and participants consistent; deleted-group updates report a conflict
instead of a permission failure. See `docs/review/recovery-boundaries-2026-11-09.md`.

- `expense-analytics.test.mjs`: project metadata, uid-based personal consumption, category inheritance and rounding, backup defaults, reporting filters/drill-down and inclusion error recovery. Real API coverage is in `api-scenarios.test.mjs`; see `docs/review/project-consumption-2026-11-09.md`.
