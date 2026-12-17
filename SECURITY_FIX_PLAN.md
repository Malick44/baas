# BaaS security fix tracker

Baseline `981b55f` · Updated 2026-12-17 · **0 of 24 verified**

7 items await review, 17 are partial and none are unstarted. All 24 remain unchecked pending full verification. Deployment exposure, historic access and recovery readiness remain unverified.

## How to track work

- Keep the IDs stable. Assign an owner and add a change link when taking an item. All items start unassigned.
- **Open** means work remains to start. **Partial** means the changes cover part of the item. **Review** means the implementation needs independent review and verification. Check the box only after the acceptance criteria are met.
- Record closure in the evidence table with the revision, reviewer, date, relevant test results and any rollout or recovery evidence. Keep credentials, user data and raw logs out of this file.
- P0 work comes first. Treat unresolved P0 items as release risks for shared, untrusted tenants. Next, prioritize restore interruption drills, OS isolation, database role separation and key rotation.

## Current evidence and blockers

Local working tree, 2026-12-17. The [initial suite](src/security-local.test.ts) and [follow-up suite](src/security-followup.test.ts) passed 76/76 with zero skips under Node 22. All seven Review items have additional isolated coverage. Tests used temporary files, benign local function code and simulated dependencies. Query-order tests cannot establish PostgreSQL semantics. Both TypeScript configurations, strict dashboard E2E type-check, syntax and whitespace checks passed. These local checks used no migration, deployment, credentials, browser session, network service or device.

Two-step enrollment uses a local [QR encoder](dashboard/qr.js), an explicit app shortcut and a collapsed manual fallback. Plain-text matrices matched a separate local encoder across all 40 QR versions. The [dashboard browser test](e2e/dashboard.e2e.ts#L1685) passed in [CI on 3c14050](https://github.com/Malick44/baas/actions/runs/50113875771). That run passed all 561 application tests and Compose checks. Two initial-user tests still expected a removed persistence control. [Updated coverage](e2e/initial-users.e2e.ts#L36) checks independent tabs and reloads. A compatible authenticator and an authorized disposable account are needed to verify scanning, same-phone handoff and completion.

| ID | Local evidence and observed result | Remaining blocker to closure |
| --- | --- | --- |
| H1 | Migration rollback, failed unlock and unknown-role denial passed. [Follow-up](src/security-followup.test.ts#L33) [Vault migration](src/function-env.ts#L25) rejected an invalid context before writes. A simulated vault checked project and name binding, blank values and role-specific visibility. [Migrator](src/migrate.ts#L29) suppresses driver messages. [Test](src/security-local.test.ts#L325) | Needs fresh and upgraded control databases, authorized vault test keys, rollback and runtime checks. Historical copies require separate review. |
| H2 | [Storage and inspector](src/api.ts#L392) use management authorization. Only explicit reveal still requests a service key in the dashboard. [Follow-up](src/security-followup.test.ts#L54) [Project resolution](src/control.ts#L492) no longer reads the service key. [Management actions](src/api.ts#L370) handle tables and user administration. Tested ordinary resolution and [denial for developers, unrelated tenants and stale placement](src/security-local.test.ts#L712). [Test](src/security-local.test.ts#L357) | Verify authenticated storage, streaming, revocation and cross-tenant denial in browser and database fixtures. Key retirement and audit still need review. No rotation performed. |
| H3 | Inspector revocation and expired refresh family retirement passed with stubs. [QR setup](dashboard/app.js#L617) keeps enrollment local. [Matrix checks](src/security-followup.test.ts#L367) passed. [Follow-up](src/security-followup.test.ts#L64) [Session lookup](src/authsvc.ts#L54) and [Realtime](src/realtime.ts#L87) rejected missing and mismatched subjects. Simulated sockets closed on expiry and lookup failure. [Test](src/security-local.test.ts#L369) | Real refresh races, expiry, ban, logout, MFA and WebSocket termination need signed sessions and PostgreSQL. Measure retention and lookup load. |
| H4 | [Verification](src/authsvc.ts#L1011) checks the bound recipient and issues sessions in the same transaction. Stale email rejection passed. [Follow-up](src/security-followup.test.ts#L113) [Address update](src/authsvc.ts#L697) clears inherited confirmation unless explicitly approved. Email, password and ban changes retire pending links. Tested query sequence and refusal of unverified provider addresses. [Test](src/security-local.test.ts#L487) | Verify reassignment races, recovery and existing linked accounts with a database and disposable mail and identity providers. |
| H5 | [Invocation filtering](src/functions.ts#L22) removed privileged headers and query keys in fixtures. The runner now bounds streamed output. [Follow-up](src/security-followup.test.ts#L135) [Sandbox](src/sandbox.ts#L46) limits syntax check time, heap and diagnostics. Concurrent benign execution and source reuse passed. Timeout and process isolation remain unverified. [Test](src/security-local.test.ts#L63) | Host identity and outbound network remain shared. Needs an isolated runner, enforced CPU, memory and network policy and forced-termination drills outside this workspace. |
| H6 | [Identity selection](src/ai/assistant.ts#L231) defaults to anonymous even with owner approval. Explicit service selection and denial passed. [Follow-up](src/security-followup.test.ts#L142) [AI checks](src/ai/assistant.ts#L278) refresh placement, enablement and service approval before reads and model turns. Simulated revocation stopped before a project connection. Planning used the selected role. [Test](src/security-local.test.ts#L391) | Dedicated database login and actual privileges, service identity opt-in, metadata visibility and mid-request moves require provisioned role fixtures. |
| H7 | [Login checks](src/pools.ts#L126) retired a mismatched connection before tenant work. [Follow-up](src/security-followup.test.ts#L150) [RPC](src/rest.ts#L356) denied implicit grants. [Pool](src/pools.ts#L141) reset on rollback and discarded connections after deadline or failed reset. Migration rollback and unlock failures also retire connections. [Test](src/security-local.test.ts#L501) | Existing grants unchanged. Separate maintenance credentials and verify actual policies, inherited permissions, overloads and connection reuse under concurrent DDL. |
| H8 | [Moves](src/clusters.ts#L196) record uncertain cleanup. Lock refusal prevented publication and cleanup in a stub. [Follow-up](src/security-followup.test.ts#L170) [Restore journal](migrations/020_restore_journal.sql) records phases and database OIDs. [Publication](src/backup.ts#L203) uses the lock session. Tests cover maintenance holds, success, failed staging and ambiguous commit without deletion. [Test](src/security-local.test.ts#L402) | No automatic journal clearance after interruption. Rehearse with independent control and project clusters, verify OIDs, audit, sessions and data integrity under connection loss. Rehearse failed DDL, lock loss, move cleanup and concurrent maintenance across clusters. |
| H9 | [Purge selection](src/control.ts#L534) excludes pending moves and restores. The query shape passed. [Follow-up](src/security-followup.test.ts#L328) [Purge](src/control.ts#L531) rechecks candidates under the shared lock. Control cleanup, status and audit share one statement. Late log writes exclude deleted projects. Tested failure, stale selection and real temporary disk prefix isolation. [Test](src/security-local.test.ts#L644) | Rehearse concurrent purge and restart with PostgreSQL and object stores. Historical tombstones, offsite archives, aggregate usage and audit retention still need inventory and approved expiry. |
| H10 | [Shared recovery](src/pitr.ts#L421) checks base and WAL digests. [Disk readback](src/security-followup.test.ts#L337) detected missing and changed bytes. [Follow-up](src/security-followup.test.ts#L184) [WAL publication](src/pitr.ts#L302) reads back writes, validates existing segments and reserves digests. Stubs rejected conflicting retries and missing bytes after acknowledged writes. [Test](src/security-local.test.ts#L442) | Claims persist for cluster lifetime. Verify store durability, interrupted publication, independent copies and measured recovery time and data loss with an isolated cluster and authorized recovery material. Legacy shared bases without a trusted digest and WAL without claims require independent review and a new verified baseline. |
| H11 | Simulated CORS policy failure withheld access. [Follow-up](src/security-followup.test.ts#L196) [Listener default](src/platform.ts#L91) passed unset, blank and explicit loopback cases. [Image](Dockerfile#L29) binds all interfaces inside its container. [Test](src/security-local.test.ts#L530) | Need built image, effective port mappings, management and runner network policy and TLS proxy checks for each topology. |
| M1 | Gateway cache policy and origin handling passed isolated checks. [Follow-up](src/security-followup.test.ts#L196) [Storage](src/storage.ts#L23) binds signed access to path and version. Tested claim checks and no-store headers. A simulated visibility change stopped the public read before fetching bytes. [Gateway](src/gateway.ts#L126) covers signing and metadata. [Test](src/security-local.test.ts#L535) | Verify proxy and browser behavior across visibility changes and expiry, including previously cached objects. |
| M2 | A delayed disk reader retained original bytes. A truncated chunk stream failed. [Follow-up](src/security-followup.test.ts#L207) [Disk copies](src/blobs.ts#L122) publish by rename. An aborted metadata commit with real temporary files preserved prior bytes and reconciliation removed only the orphan. Simulated failed deletions retried. [Test](src/security-local.test.ts#L644) | Test ambiguous commits, concurrent readers and interrupted queue draining with PostgreSQL and S3. Existing orphans and abandoned temporary files still need an inventory. |
| M3 | [Bucket recheck](src/storage.ts#L148) rejected oversized objects, invalid sizes and disallowed MIME types. [Follow-up](src/security-followup.test.ts#L228) [Storage lock and quota](src/storage.ts#L143) cover uploads and copies. Stubbed over-limit copies never touched bytes. Empty check and bucket deletion now share one locked transaction. [Test](src/security-local.test.ts#L687) | Verify concurrent RLS writers, copies, replacement and deletes on multiple nodes. Direct database mutations bypass API accounting. Measure aggregate cost. |
| M4 | Commit failure suppressed the tentative response. [Follow-up](src/security-followup.test.ts#L240) [REST writes](src/rest.ts#L272) rejected zero or multiple rows before simulated commit. Tested POST, PATCH, DELETE, RPC and minimal responses. [Test](src/security-local.test.ts#L565) | Confirm real rollback, triggers, minimal responses and returned rows against PostgreSQL. |
| M5 | A simulated commit failure withheld the driver message. [Follow-up](src/security-followup.test.ts#L240) [Management SQL](src/admin-sql.ts#L33) and [REST](src/rest.ts#L134) rejected raw diagnostics. Generic framework client errors replace parser messages. Request IDs reviewed statically. [Test](src/security-local.test.ts#L583) | Need end-to-end error and correlation checks across management, gateway, streaming and driver failure paths. |
| M6 | The scheduler withheld simulated diagnostics and continued other jobs. [Follow-up](src/security-followup.test.ts#L298) [Request logs](src/usage.ts#L11) reduce storage and authentication paths on write and historical read. Category mapping passed repeated application. Legacy function diagnostics tested separately. [Test](src/security-local.test.ts#L468) | Need synthetic capture across all sinks and approved historic log and backup retention decisions. No stored records inspected. |
| M7 | Automatic dashboard key requests were removed. Project switching now clears assistant and editor state. [Follow-up](src/security-followup.test.ts#L54) [Dashboard state](dashboard/session.js) removes persistent legacy state and rejects stale responses. Simulated storage, project and account changes passed. [Router](dashboard/app.js) clears state when leaving a project. [Test](src/security-local.test.ts#L590) | Requires browser sessions for account switching, refresh, duplicate tabs, late responses and sign-out. Script access to active sessions remains. |
| M8 | Competing removals preserved an owner in a serialized in-memory test. [Follow-up](src/security-followup.test.ts#L251) [Membership](src/members.ts#L236) rechecks caller and last owner under the organization lock. Tests cover rollback, stale authority and a broken rollback retiring the connection. [Test](src/security-local.test.ts#L609) | Verify competing demotions, removals and account deactivation with independent database sessions. |
| M9 | Changed callback and site destinations were rechecked. [Follow-up](src/security-followup.test.ts#L280) [Redirect policy](src/redirects.ts#L2) passed origin, path, transport and native cases. [Auth selection](src/authsvc.ts#L768) refused a removed destination and suppressed an invalid default. [Test](src/security-local.test.ts#L621) | Verify provider, recovery and login completion with disposable callbacks and confirm ownership of permitted native schemes. |
| M10 | Plan downgrade invalidated cached grants. A [secondary writer](src/security-followup.test.ts#L349) honored the shared size measurement. [Follow-up](src/security-followup.test.ts#L289) [Admission](src/usage.ts#L90) shares grants and propagates a failed claim to queued callers. Concurrent waiters received 503 and a new request recovered. Leader startup and housekeeping reviewed statically. [Test](src/security-local.test.ts#L631) | Test simultaneous starts, leadership loss, uneven routing, stranded leases and outage recovery with independent nodes. Database measurements can lag and a missing first sample is treated as zero. |
| M11 | [Tool deadlines](src/backup.ts#L13) start only on successful spawn. The [missing executable test](src/security-followup.test.ts#L382) exited without a live timer. Inspector revocation stopped delivery. Duration and buffered output limits were reviewed in source. [Follow-up](src/security-followup.test.ts#L64) [Cancellation](src/pools.ts#L90) bounds the cancel connection and query. Restore, PITR and move connections gained timeouts. Deadline retirement was simulated. Syntax checks now have a ten-second limit. [Test](src/security-local.test.ts#L109) | Verify slow streams, cancellations, subprocess descendants, memory ceilings and cross-project fairness under controlled load. Request timeouts alone do not bound handler execution. |
| M12 | Scheduler error handling and [post-lock schedule recheck](src/security-followup.test.ts#L320) passed. [Follow-up](src/security-followup.test.ts#L298) [Backup handlers](src/api.ts#L77) denied all project roles. Mocked operator refusal prevented work and approval dispatched one job. Handler tests bypass real HTTP authentication. [Test](src/security-local.test.ts#L450) | Run authorized role matrix, scheduler and project restore tests with a disposable cluster and operator fixture. |
| M13 | Installed direct runtime package versions matched the lockfile. [Follow-up](src/security-followup.test.ts#L357) [Manifest](package.json) and [lock](package-lock.json) matched all 16 direct versions. Local tests checked SHA-512 metadata presence for non-root entries. Package contents and provenance remain unverified. [Test](src/security-local.test.ts#L475) | Local files lack verified image digests, action commit IDs and current advisory data. Require authenticated provenance and offline advisory snapshot or authorized registry review before pinning or granting exceptions. |

### Reproducing the isolated checks

Use the existing local Node 22 toolchain in a clean environment without application configuration. No install, service startup or database is required for these checks.

```sh
node --import tsx --test --test-reporter=spec src/security-local.test.ts src/security-followup.test.ts
node node_modules/typescript/bin/tsc --noEmit --pretty false
node node_modules/typescript/bin/tsc -p tsconfig.build.json --noEmit --pretty false
node node_modules/typescript/bin/tsc --target ES2022 --module NodeNext --moduleResolution NodeNext --strict --skipLibCheck --noUncheckedIndexedAccess --noEmit e2e/dashboard.e2e.ts
node --check dashboard/app.js
node --check dashboard/session.js
node --check dashboard/qr.js
node --check src/function-runner.mjs
git diff --check
```

### H7 role checks to rehearse

| Identity | Tables and views | Functions and pooled state |
| --- | --- | --- |
| Anonymous and authenticated | Check grants, view ownership and RLS separately per tenant and subject | Direct grants for each overload. Verify claims and role reset on success, error and cancellation. |
| Assistant | Check selected role, read-only access and explicit service mode separately | Confirm planning never elevates beyond selection and cannot persist state. |
| Service and maintenance | Service access remains broad. Restrict database administration to provisioning and recovery. | Verify no management identity or session settings reach ordinary requests. |

### M13 inventory

Runtime packages are @anthropic-ai/sdk 0.129.0, argon2 0.45.3, bcrypt 6.0.0, fastify 5.12.5, nodemailer 10.0.13, pg 8.23.0 and ws 8.22.0. The manifest lists nine development dependencies. Deployment and CI inputs include Node 22 bookworm-slim, PostgreSQL 15 and 16 bookworm, Caddy 2, chrislusf/seaweedfs and zenko/cloudserver. Action references include checkout, setup-node and upload-artifact v4, Docker setup-buildx and login v3, metadata v5 and build-push v6. Tags remain mutable.

## First batch

| ID | Local changes | Verification still needed |
| --- | --- | --- |
| H1 | [Vault migration](src/function-env.ts#L25), [settings API](src/control.ts#L331), [function runtime](src/functions.ts#L75) and [dashboard](dashboard/app.js#L2989) | Fresh and existing control databases, wrong-key rollback, permissions, partial edits and runtime delivery. See `control.test.ts`, `functions.test.ts` and `dashboard.e2e.ts`. |
| H3 | [Session checks](src/authsvc.ts#L48), [gateway](src/gateway.ts#L173), [Realtime](src/realtime.ts#L87), [SDK](src/client.ts#L330) and [CLI](src/cli.ts#L180) | Expiry, concurrent rotation, logout, ban, recovery, MFA removal, socket closure and database load. See auth, gateway, client, CLI, WebAuthn and Realtime tests. |
| H4 | [Email policy](src/authsvc.ts#L215) stays in effect on nodes without SMTP. | See `auth-flows.test.ts`. Verify policy behavior after a configuration change and complete the remaining identity review. |
| H6 | [Cluster checks and extended protocol](src/ai/assistant.ts#L183) | Review `ai.test.ts` and `ai-identity.test.ts`. Confirm behavior during cluster moves and verify planning permissions. |
| H9 | [Settings deletion on purge](src/control.ts#L531) and removal of legacy function values for purged projects | Confirm purge safety across stores, restarts and concurrent lifecycle operations. |
| H10 | [PITR option defaults](src/pitr.ts#L107) and [duplicate WAL content checks](src/pitr.ts#L297) | Review `pitr.test.ts` and `pitr-shared.test.ts`. Verify concurrent archive writes and independent recovery. |
| H11 | [Compose](docker-compose.yml#L56) and [multi-node](docker-compose.nodes.yml#L24) bind HTTP to loopback. [.dockerignore](.dockerignore) excludes environment files. | Confirm each supported deployment's effective listeners, TLS boundaries, build context and proxy access. |
| M6 | [SQL](src/api.ts#L350), [AI](src/ai/assistant.ts#L479), [function](src/functions.ts#L40), [pipeline](src/pipelines.ts) and [delivery](src/authsvc.ts#L287) logging changes | Inspect synthetic log fixtures and historic read paths. Confirm retention policy and review remaining diagnostic sinks. |
| M12 | [Management API](src/api.ts#L77), [CLI](src/cli.ts) and [dashboard](dashboard/app.js#L2949) restrict manual cluster backups to operators | Verify all project roles are denied, operator and scheduled backups still work, and project restore remains scoped. See `pitr*.test.ts` and `scripts/smoke.sh`. |

## Second batch · P0

The following notes describe the second batch. Current evidence above supersedes these initial limits.

| ID | Changes and evidence | Remaining work before closure |
| --- | --- | --- |
| H8 | [Restore publication](src/backup.ts#L183) serializes restores with a database advisory lock, rechecks placement under a project row lock and renames both databases in one transaction. [Staging](src/backup.ts#L183) clears session and challenge records. [PITR](src/pitr.ts#L469) uses the same path. | Review [restore cases](src/ops.test.ts#L305). Exercise interrupted commits, stale staging databases, concurrent moves and session invalidation across nodes. Migration 020 now records operation state. Interrupted cleanup requires operator reconciliation. The subsequent batch extended locking across preparation. |
| H7 | [Provisioning](src/provision.ts#L284) changes new service-role routine defaults. [RPC](src/rest.ts#L356) requires explicit grants for ordinary callers across all overloads. | Review [gateway cases](src/gateway.test.ts#L174) and [dashboard grants](e2e/dashboard.e2e.ts#L599). Review existing databases separately, test inherited privileges and concurrent schema changes, and separate elevated database roles. |
| H5 | [Runner](src/sandbox.ts#L50) creates a private read-only source file for each syntax check and invocation and cleans up on completion. [Function tests](src/functions.test.ts#L155) cover delete and recreate. | Verify concurrent invocation, timeout and interrupted cleanup. The runner still needs a separate OS identity and enforced network isolation. |
| H2 | [Key API](src/api.ts#L274) separates ordinary and privileged reads. [Control plane](src/control.ts#L318) authorizes and audits privileged reads. [Dashboard](dashboard/app.js#L186) requests the key when needed. [Function environments](src/functions.ts#L71) omit the platform service key. | Verify [roles and tenant boundaries](src/control.test.ts#L110), CLI output, dashboard operations and function compatibility. Replace remaining privileged browser operations with narrow server-side actions. Implement key rotation and retirement. |

## P0 · Deployment and recovery

- [ ] **H11 · Partial · Deployment defaults.** Require HTTPS for externally reachable services, restrict management access and separate function networking. Confirm plain HTTP stays private and build images exclude local secrets in each deployment variant.
- [ ] **H10 · Partial · Independent recovery.** Make WAL writes atomic across nodes. Protect independent copies of control data, databases, objects and recovery keys. Record a successful isolated recovery, integrity checks, elapsed time and measured data loss against agreed targets.
- [ ] **H8 · Partial · Safe restore and moves.** Serialize conflicting operations across nodes, persist recovery state and invalidate restored sessions and stale connections before reopening access. Demonstrate deterministic restart and rollback at every swap boundary with other tenants unaffected.
- [ ] **M12 · Review · Cluster backup authorization.** Only operators and the scheduler can start physical cluster backups. Confirm project permissions cannot authorize this action and eligible owners retain project-scoped restore.

## P0 · Secrets and identity

- [ ] **H1 · Review · Function secrets.** Verify old and new values are vault-encrypted and absent from settings and logs, including historical settings upgrades. Confirm only authorized roles see names, updates preserve other entries and the correct project receives its values. Review prior copies for rotation.
- [ ] **H2 · Partial · Privileged keys.** Minimize service-key access in management responses and function environments. Require explicit authorization, audit disclosure and support rotation with bounded retirement of old keys. Verify ordinary roles and unrelated projects cannot retrieve them.
- [ ] **H3 · Review · Session lifecycle.** Confirm revoked, banned and expired users lose HTTP and Realtime access. Validate seven-day refresh inactivity and 30-day absolute limits, atomic refresh and logout behavior. Check database cost and retention of the original session record.
- [ ] **H4 · Partial · Identity verification.** Enforce configured confirmation requirements even when delivery is unavailable. Review provider linking, email changes and recovery. Confirm unverified identities cannot inherit verified access across these transitions.

## P0 · Database, functions and AI

- [ ] **H7 · Partial · Database least privilege.** Separate application, management and maintenance privileges. Limit SQL, RPC execution and default grants. Record a role and tenant access matrix covering tables, views, functions, RLS and pooled connection reuse.
- [ ] **H5 · Partial · Function isolation.** Run untrusted code in a separate OS and network security boundary. Keep invocation source private and independent of version reuse. Verify resource limits, private network restrictions and safe redeployment after deletion.
- [ ] **H6 · Partial · Assistant isolation.** Use dedicated least-privilege identities for model reads and proposal planning. Confirm schema access, selected identity and placement stay bounded through moves and configuration changes. Keep execution behind separate approval.

## P1 · Data lifecycle and storage

- [ ] **H9 · Partial · Complete purge.** Inventory live data, settings, function files, backup copies and scratch paths. Make purge retryable, observe retention requirements and verify cleanup after failure. Document any retained data and expiry.
- [ ] **M1 · Review · Private caching.** Set explicit private or no-store policies for protected and signed object responses. Verify public and private responses remain separate when authorization or bucket visibility changes.
- [ ] **M2 · Partial · Object consistency.** Coordinate blob writes and metadata transitions. Reconcile abandoned objects and failed deletes. Confirm a failed overwrite preserves the last complete object across supported stores.
- [ ] **M3 · Partial · Quota accounting.** Reserve capacity atomically across concurrent uploads and release it on failure. Verify replacements, retries and deletes leave accurate usage across nodes.

## P1 · APIs and accounts

- [ ] **M4 · Review · REST writes.** Enforce requested row cardinality before commit. Verify rejected singular writes leave the database unchanged and successful responses describe committed rows.
- [ ] **M5 · Partial · Error handling.** Map database and driver errors to stable public responses with correlation IDs. Verify internal SQL, schema details and sensitive values stay out of untrusted responses.
- [ ] **M6 · Partial · Audit and diagnostics.** Keep useful event metadata while excluding raw SQL, prompts, delivery content, addresses and stderr. Review existing stored records and backups under an approved retention policy. Confirm redaction on new writes and historical reads.
- [ ] **M7 · Partial · Browser state.** Reduce browser exposure of management credentials and SQL history. Scope state to the user and project, clear it at sign-out and verify account and project switches in the same browser.
- [ ] **M8 · Review · Organization ownership.** Serialize membership changes that affect the last owner. Verify competing changes cannot leave an organization without an active owner.
- [ ] **M9 · Review · Redirect policy.** Centralize destination validation for login, recovery and provider callbacks. Confirm only approved destinations receive credentials and production redirects require secure transport.

## P2 · Reliability and dependencies

- [ ] **M10 · Partial · Multi-node coordination.** Verify startup and scheduled work are safe under simultaneous starts and failover. Enforce shared limits under uneven routing and document degraded behavior.
- [ ] **M11 · Partial · Resource bounds.** Bound request, query, job, stream and connection lifetimes and sizes. Confirm cancellation releases resources and one busy project cannot starve others.
- [ ] **M13 · Partial · Supply chain.** Inventory locked packages, image digests and CI actions. Pin deployment inputs, review advisories in an authorized environment and record remediation or time-bounded exceptions.

## Interrupted restore review

[Operator inventory](src/api.ts#L586) lists ongoing and interrupted restores at `GET /v1/admin/restores`. A row alone does not establish a crash. Confirm no active job remains before review. Preserve all copies and match the recorded cluster, live database and temporary names against the recorded OIDs. During staging the identifiers may still be absent. During publishing either commit outcome is possible. During cleanup verify publication, audit and session invalidation before retiring anything. Never clear a hold based on age. No automatic resolution or destructive operator action was added.

[Move inventory](src/api.ts#L178) at `GET /v1/admin/moves` reports pending destinations and cleanup holds from [migration 021](migrations/021_recovery_integrity.sql). Preserve both placements until an operator verifies the authoritative copy, role ownership, access, audit and recovery readiness. Even an unsuccessful destination creation can leave partial database state. A hold prevents another move and purge.

## Release checks

- [ ] Review [second batch compatibility](README.md#p0-compatibility-changes). Inventory integrations that rely on implicit grants or automatic key access.
- [ ] Rehearse logical and point-in-time restores, including rollback before commit, uncertain commit status and post-commit cleanup. Confirm the live database, new sign-ins, old session rejection and unaffected tenants.

- [ ] Review the [upgrade notes](README.md#production), including older dashboards, full-map settings replacements, session compatibility and proxy bindings.
- [ ] Independently review the changes and run the relevant regression suites in an authorized, disposable environment using synthetic data. Record results below.
- [ ] Rehearse migrations 017–021 using the platform migrator and rehearse rollback using a protected, compatible snapshot. Verify master-key recovery separately. Avoid mixed application versions.
- [ ] Verify tenant access, recovery and performance before rollout. Record an accountable decision for remaining P0 risks. Keep deployment approval separate from code review.

## Closure evidence

| ID | Owner | Change or revision | Reviewer and date | Verification and remaining risk |
| --- | --- | --- | --- | --- |
| — | — | — | — | No items verified yet. |
