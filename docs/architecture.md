# Architecture

## Runtime and persistence boundaries

```mermaid
flowchart LR
    H[DeepSeek Harness GitHub source] -->|pinned checkout| S[Catalog sync]
    S --> J[Generated catalog JSON]
    T[GitHub dsh-plugin Topic] -->|daily cutoff snapshot| CSync[Community catalog sync]
    CSync --> J
    CSync --> TA[Topic analysis ledger]
    T[Public DSH.Tools index] -->|discovery-only sync| E[Ecosystem JSON]
    J --> A[Astro static build]
    E --> A
    J --> P[Compact DSH directory snapshot]
    P --> DP[DSH Settings plugin]
    A --> W[Cloudflare Workers Static Assets]
    U[Developer] --> C[dshpub CLI]
    C -->|resolve exact commit + validate bundle| G[Public plugin Git repository]
    C -->|invoke| D[dsh plugin add]
    C -. best effort intent/completion .-> API[Worker /api]
    API --> DB[(Cloudflare D1)]
    W --> U
    DB --> API
```

- GitHub owns plugin source, README content, and catalog provenance.
- DSH.Tools supplies a checked-in discovery snapshot; every ecosystem record points back to its
  canonical GitHub repository and carries no compatibility, installability, review, or safety claim.
- The generated JSON is a build artifact checked into this repository for deterministic static
  builds. Astro consumes the community JSON through a declared module boundary, so TypeScript
  checks the application without inferring the shape of every generated record. Catalog entries
  store pinned `raw.githubusercontent.com` README URLs rather than README bodies. The Astro build
  embeds sanitized README HTML when it can fetch it within three seconds, and renders the source
  link instead if the fetch fails or times out (`DSH_SKIP_README_FETCH=1` is for offline checks).
- The DSH plugin generator projects the same public `plugin` and `bundle` records into a smaller
  checked-in snapshot. Its browser bundle reads only that local data, contributes one
  `settings.section`, and has an empty Host `apply`; browsing performs no network fetch and loads no
  third-party package.
- Astro owns SEO-friendly English and Chinese pages; catalog filtering uses small client scripts.
- Cloudflare Workers Free allows 20,000 static files per version (Paid: 100,000) and 25 MiB per
  file. Bilingual plugin detail HTML crossed 20,000 pages at 9,819 community entries (commit
  `a5c775`). The production deploy still prerenders every detail URL, then packs
  `community-automated` HTML into `/_plugin-pages/{locale}/*.json` shards so the uploaded asset
  count stays inside the Free limit. Official, reviewed, and submitted pages remain individual
  files; the Worker reconstructs packed URLs. `wrangler.jsonc` `build.command` runs the pack step
  before every `wrangler deploy`.
- The Worker runs before static assets for `/`, `/api/*`, and `/en|zh/plugins/*`.
- D1 stores install event state, aggregate counters, and the public operational state of plugin
  submissions. It does not store plugin code, submitter identities, GitHub App private keys, or
  installation tokens.

## Asynchronous plugin submission

```mermaid
sequenceDiagram
    actor User
    participant Browser as Submission page
    participant Turnstile
    participant Worker as Cloudflare Worker API
    participant D1
    participant Workflow as PluginSubmissionWorkflow
    participant App as dsh.pub GitHub App
    participant PR as GitHub Pull Request
    participant Actions as Existing GitHub Actions
    participant Main as main + Cloudflare deployment

    User->>Browser: Submit public owner/repository
    Browser->>Turnstile: Complete plugin-submission challenge
    Browser->>Worker: POST /api/submissions + token + Idempotency-Key
    Worker->>Turnstile: Verify token, action, and hostname
    Worker->>D1: Insert queued submission
    Worker->>Workflow: create(id = submissionId, params)
    Worker-->>Browser: 202 + submissionId + statusUrl

    Workflow->>D1: queued -> creating_pr
    Workflow->>App: Create short-lived installation token
    App-->>Workflow: Repository-scoped token
    Workflow->>PR: Create/find branch, commit, and Pull Request
    Workflow->>D1: Record pr_created + PR URL

    loop Until PR URL or terminal failure
        Browser->>Worker: GET /api/submissions/:id
        Worker->>D1: Read public submission state
        Worker-->>Browser: queued / creating_pr / pr_created / already_submitted / failed
    end

    PR->>Actions: Trigger pull_request_target checks
    Actions->>Actions: Static validation, unit tests, E2E, build
    Actions->>PR: Merge validated PR with merge commit
    PR->>Actions: Trigger trusted main integration
    Actions->>Main: Regenerate and commit catalog
    Main->>Main: Existing Cloudflare Git deployment publishes main
```

The synchronous browser request ends after the durable job is accepted; GitHub latency and retries
remain inside the Workflow. The browser polls D1-backed status and receives the Pull Request URL as
soon as it exists. D1 is the product-facing job ledger, while GitHub remains the source of truth for
the Pull Request, checks, merge commit, catalog commit, and deployment history.

Turnstile rejects automated submissions before a Workflow is created. The API also requires an
`Idempotency-Key`; the same UUID is used as both the D1 primary key and Workflow instance ID, so a
browser retry cannot intentionally create a second job for the same request. A key reused with a
different repository is rejected.

The Workflow's GitHub step is retry-safe: it creates or finds the deterministic submission branch
and Pull Request. It requests a short-lived installation token only inside that step and returns
only non-secret identifiers such as commit SHA, Pull Request number, and URL. The App private key
and installation token must never enter D1, the immutable Workflow event payload, persisted step
outputs, logs, or frontend responses. The repository ID is passed when requesting an installation
token so the token remains limited to the dsh.pub repository.

The existing `pull_request_target` workflow keeps its trust boundary: it checks out trusted registry
code from the base commit, reads the submission from the exact Pull Request head commit, never
executes code from the nominated plugin repository, and merges only when the pinned head and base
still match the validated revisions.

## Repository layout

```text
apps/
├── web/        Astro static site and browser interactions
├── server/     Cloudflare Worker API and static-asset routing
├── cli/        Git bundle installer and best-effort telemetry
└── dsh-plugin/ Read-only DSH Settings directory and committed client bundle
packages/
└── catalog/    generated Registry and ecosystem snapshots, shared topics, schema, and sync tests
migrations/    D1 schema
```

## Install protocol

```mermaid
sequenceDiagram
    participant CLI as dshpub CLI
    participant API as dsh.pub Worker
    participant Git as GitHub
    participant DSH as Native dsh CLI
    participant D1

    CLI->>Git: fetch requested ref at depth 1
    CLI->>CLI: validate package.json dsh.bundle.patch and resolve exact commit
    CLI->>CLI: remove temporary validation checkout
    CLI->>API: POST install-intent(eventId, slug, exact commit)
    Note over CLI,API: Failure is non-blocking
    CLI->>DSH: dsh plugin --profile P add commit-pinned Git spec
    alt native install succeeds
        CLI->>API: POST install-completion(eventId)
        API->>D1: pending -> completed + idempotent counter
    else validation/install fails
        CLI-->>CLI: exit non-zero; never send completion
    end
```

The current built-in Harness bundle layers have no install events: they require the Harness
monorepo's `workspace:` dependency graph and are not independently installable Git packages. For a
future external bundle, the public number means exactly “completed installs reported by this CLI.”
Direct clones, native `dsh plugin add`, offline use, and telemetry opt-out are intentionally
invisible.

## Web stack decision

Astro static generation is selected over a client-only React/Vite app because the dominant objects
are public catalog and detail pages that benefit from complete HTML, stable URLs, low JavaScript,
and build-time localization. A server-rendered Next.js application would add runtime and deployment
surface without an MVP need for authenticated or per-user rendering.

## API surface

| Method | Route                      | Purpose                                                 |
| ------ | -------------------------- | ------------------------------------------------------- |
| `GET`  | `/api/plugins`             | Search the registry and return only matching entries    |
| `GET`  | `/api/submission-config`   | Return the public Turnstile site key                    |
| `POST` | `/api/submissions`         | Verify Turnstile, persist a job, and start the Workflow |
| `GET`  | `/api/submissions/:id`     | Read submission status and the Pull Request URL         |
| `POST` | `/api/install-intents`     | Idempotently record a pending CLI event                 |
| `POST` | `/api/install-completions` | Complete a known pending event and increment once       |
| `GET`  | `/api/plugins/:slug/stats` | Read a plugin's completed CLI install total             |

`GET /api/plugins` is the Agent-facing search surface. `/plugins.json` stays the complete public
document, but at the current catalog size it is several megabytes and exceeds a model-facing fetch
limit, so the Worker searches a compact projection instead: the web build emits
`/plugins-search.json` from the same catalog entries (dictionary-coded positional tuples, built by
`packages/catalog/src/plugin-search.ts`), and the route loads it once per isolate through the
`ASSETS` binding. The route accepts `q`, `category`, `type`, `installable`, `builtIn`, `limit`
(1–50, default 20), and `offset`, requires every `q` term to match, and returns the same entry shape
as `/plugins.json` — including the commit-pinned `install.command` — so an Agent never has to carry
the full dump.

Install intents and statistics also require a slug from the checked-in installable registry; this
keeps arbitrary keys out of D1 but does not prove that a caller used the CLI. CORS is limited to the
production site and localhost development origins. Rate limiting and stronger abuse controls remain
an operational layer; event IDs provide idempotency, not identity or proof of use.

## GitHub repository protection boundary

The GitHub App is installed only on `dsh-pub/dsh-pub`. Worker installation tokens are restricted to
that repository ID and to Contents and Pull requests write access. GitHub Actions also needs the
repository variable `DSH_PUB_APP_CLIENT_ID` and repository secret
`DSH_PUB_APP_PRIVATE_KEY_PKCS8`. These Actions names avoid GitHub's reserved `GITHUB_` prefix; the
Worker keeps its existing `GITHUB_APP_*` bindings. The App mints separate short-lived tokens at the
point of use:

| Workflow operation                   | App token permission   | Timing                                  |
| ------------------------------------ | ---------------------- | --------------------------------------- |
| Refresh a submission branch          | `pull_requests: write` | Only after exact PR/base/head checks    |
| Commit a validated generated catalog | `contents: write`      | Only after every quality gate and build |

The untrusted Pull Request validation job cannot access the App action, private key, or token. PR
queries and the final merge API call continue to use the job-scoped `GITHUB_TOKEN`; only the
`update-branch` request and trusted catalog fast-forward push use the App identity.

Two active repository rulesets protect `refs/heads/main`:

| Ruleset              | Rules                               | Bypass actors                          |
| -------------------- | ----------------------------------- | -------------------------------------- |
| `main-pr-gate`       | Pull Request; merge commits allowed | dsh.pub GitHub App Integration, always |
| `main-ref-integrity` | deletion; non-fast-forward          | none                                   |

The split is a security boundary: bypass applies to an entire ruleset. Combining these rules would
let the App bypass deletion and non-fast-forward protection while committing the catalog. Do not
add repository administrators, organization administrators, repository roles, or the GitHub Actions
Integration as bypass actors. The PR gate intentionally has zero required approvals and no required
status-check rule because the trusted submission workflow already performs and pins the complete
validation before calling the merge endpoint.

## Submission runtime configuration and deployment

`wrangler.jsonc` binds `DB`, static `ASSETS`, and `PLUGIN_SUBMISSION_WORKFLOW` to one Worker whose
main module exports both the default fetch handler and the named `PluginSubmissionWorkflow` class.
No cross-script `script_name` or service binding is required.

| Name                           | Classification   | Runtime use                                           |
| ------------------------------ | ---------------- | ----------------------------------------------------- |
| `TURNSTILE_SITE_KEY`           | Public config    | Render the browser challenge                          |
| `TURNSTILE_SECRET_KEY`         | Secret           | Verify Turnstile server-side                          |
| `GITHUB_APP_CLIENT_ID`         | Config           | Identify the GitHub App when signing its JWT          |
| `GITHUB_APP_INSTALLATION_ID`   | Config           | Select the repository-scoped App installation         |
| `GITHUB_APP_PRIVATE_KEY_PKCS8` | Secret           | Sign the GitHub App JWT; PKCS#8 PEM only              |
| `GITHUB_TARGET_REPOSITORY_ID`  | Config           | Restrict the installation token to the target repo ID |
| `PLUGIN_SUBMISSION_WORKFLOW`   | Wrangler binding | Start and inspect durable submission instances        |
| `DB`                           | Wrangler binding | Persist install metrics and public submission states  |

Production deploys must preserve this ordering:

```bash
npm run build
npx wrangler d1 migrations apply DB --remote
npx wrangler secret put TURNSTILE_SITE_KEY
npx wrangler secret put TURNSTILE_SECRET_KEY
npx wrangler secret put GITHUB_APP_CLIENT_ID
npx wrangler secret put GITHUB_APP_INSTALLATION_ID
npx wrangler secret put GITHUB_APP_PRIVATE_KEY_PKCS8
npx wrangler secret put GITHUB_TARGET_REPOSITORY_ID
npx wrangler deploy
```

The build proves the static and Worker bundle is packageable; the remote migration creates the D1
submission ledger before new code can address it; secrets/config are then bound to the Worker; and
the final deploy publishes the assets, API, Workflow class, and bindings together. Local development
uses ignored `.dev.vars` values and `npx wrangler d1 migrations apply DB --local`. Workflows run in
local Wrangler mode; `wrangler dev --remote` and remote Workflow bindings are not supported.

## Verified analytics

GA is initialized by `apps/web/src/lib/analytics.ts` only after a per-page Turnstile
challenge with action `analytics` passes `/api/analytics-verify`. The server calls
Siteverify and checks success, hostname and action. Configuration and verification
responses are `no-store`; tokens are not cached or shared with plugin submission.
The two widgets share a script loader, but retain independent actions and tokens.

This uses the existing `TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET_KEY` and build-time
`PUBLIC_GA_MEASUREMENT_ID`. No database, routing or CLI changes are needed. With no
GA ID, no analytics challenge runs. Missing configuration, failed verification or
timeouts leave GA off while content remains accessible. The widget appears only
if Turnstile requires interaction. Every full page navigation verifies again.

The initial URL/referrer are preserved and one config call sends the page view,
with `traffic_verification=turnstile`. Do not also send a manual page view.
This is a collection-quality measure, not a security boundary against clients
sending fabricated events directly to Google. It can undercount short visits,
blocked scripts and verification failures. Pre/post GA comparisons must mark the
rollout date and account for this measurement change. Compare GA with Cloudflare
request trends and Turnstile results; a lower GA count alone is not success.

Rollback: revert the analytics-verification change and redeploy through the same
Git integration. No schema migration or credential rotation is required.
