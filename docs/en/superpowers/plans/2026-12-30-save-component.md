# Selective component save implementation plan

**Goal:** After editing A and B in one session, save B only. A stays unchanged on disk and pending in memory. Preserve full saveSession semantics.
**Architecture:** Separate saveComponent({ sessionId, expectedRevision, selector: { packageId, componentResourceId } }). Only original locked, completely read, full-fidelity imports with independent unbranched plain text edits in v1. No redirection or full-save fallback.

**Stack:** TypeScript, Core project-io/UAM, Backend, Node, MCP, AVA.

## 1. Independent foundations (parallel)
- [ ] Extract pure serializeComponentXml in packages/core/src/io/component-xml-writer.ts via project-io. Compare bytes with existing writer and retain rejection checks.
- [ ] Track pending identities and accounted revisions in packages/backend/src/services/component-save-ledger.ts. Mixed or uncertain operations block selective saves persistently. Test reverse order, repeats, failure, reverts and multi-component batches.
- [ ] Implement optional conditional single-file replacement in Backend node.ts and node-session-lock.ts. Test ownership, containment, links, stale bytes, staging failures and unrelated file identity. Never swap the project directory.

## 2. Session integration
- [ ] Wire import bytes, successful edits and existing session queue through Backend runtime-service, authoring-service and persistence-service. Require unique owned paths, verify descriptors, lock, original vs canonical XML and candidate reread. Reject uncertainty. Require reopen after whole save without reliable baseline.
- [ ] Start red in unity-save-component.integration.test.ts. After saving B keep (2,0,true), repeat without writing, then save A for (2,2,false). Check all disk bytes, independent reread, cache, events, concurrent close, retry and stale revisions.

## 3. Public contract and review
- [ ] Backend capability schema 16, distinct method, error and result. Require explicit MCP permission without bypassing existing gates. Update bilingual docs, not Skill. Run pnpm contracts:generate and pnpm contracts:check.
- [ ] For each task run pnpm exec ava --no-cache --serial with target tests red then green, commit separately and review independently. Run pnpm typecheck, pnpm lint:ci and offline regressions. Register only reviewed Unity/native project.save axes without borrowing other contexts.
