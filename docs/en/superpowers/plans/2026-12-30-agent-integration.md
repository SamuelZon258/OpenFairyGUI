# Agent Integration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship one installable OpenFairyGUI Skill and bilingual instructions for four client entry points.

**Architecture:** Backend owns the source. `contracts:generate` produces both offline documentation and the public distribution. Clients use installed capabilities; the repository does not write personal settings.

**Tech Stack:** Node.js 22+, pnpm 10.14.0, node:test, Skills CLI, VitePress, MCP stdio.

**Spec:** [Integration design](../specs/2026-12-30-agent-integration-design.md)

## Global Constraints

- Keep `0.8.0-preview.1`, release assets, tags and npm channels unchanged. Edit sources, never generated output.
- Distinguish the ZIP from the independent GitHub Skill. Keep unauthorized projects, credentials, personal policies and machine paths out of the repository.
- Report unverified platforms or capabilities. Documentation checks are not live client tests.

## Review Focus

1. Older ZIP indexes lack independently added documents (T1).
2. Distribution drift, missing files or stale generated output (T1).
3. Treating installation as permission to edit, or falling back to raw XML (T1).
4. Accidentally using global `agy mcp add` for project configuration or replacing other servers (T2).
5. Windows paths, launchers, Node versions and accidental upstream installs (T2).

## T1: One Skill source and verified distribution

**Files:** `packages/backend/docs/skills/openfairygui/SKILL.md`, `scripts/contracts/output.mjs`, `scripts/contracts.test.mjs`, generated `skills/openfairygui/SKILL.md` and `packages/backend/src/generated/docs.ts`.

**Interfaces:** Extend the relative path to content map returned by `generatedFiles(contract, root)`. Keep the existing `skill` document ID.

- [ ] Record isolated baselines with the previous Skill and no Skill: target the reward panel, plan three states and an entrance transition, and stop on ambiguous targets or unavailable tools. Record failures verbatim. Add behavior guidance only for observed gaps.
- [ ] Add `distributed Skill matches installed Skill` in `scripts/contracts.test.mjs`: check `files['skills/openfairygui/SKILL.md'] === source` after newline normalization, and equality with `docs.skill`. Run `node --test scripts/contracts.test.mjs` and observe the missing distribution failure.
- [ ] Reuse validated `skillDocuments` in `generatedFiles`. Keep directory and YAML name `openfairygui`, begin description with `Use when`, and address observed gaps with task lookups, one example, pitfalls and stop conditions. Do not copy schemas.
- [ ] Pass `pnpm contracts:generate`, `node --test scripts/contracts.test.mjs` and `pnpm contracts:check`. In a temporary consumer directory, `npx skills@1.13.1 add <absolute-repository-path> --list` must discover one `openfairygui`; verify manual copy parity.
- [ ] Repeat scenarios, using at least five fresh contexts per variant for behavioral wording. Inspect every outlier and retest fixes. Do not substitute this for model-specific release evaluation. Commit only named sources, tests and generated files.

## T2: Bilingual setup and integration

**Files:** `README.md`, `README_EN.md`, `docs/{,en/}guide/getting-started.md`, `docs/{,en/}guide/installed-docs.md`; check navigation in `docs/{,en/}README.md`.

**Interfaces:** Use T1's `skills/openfairygui/`, launch stdio with `node <extracted-directory>/node_modules/@openfairygui/mcp/bin/ofgui-mcp.cjs`. Restrict `OPENFAIRYGUI_ALLOWED_PROJECT_ROOTS` to authorized paths.

- [ ] Identify gaps in project/user configuration, installation, reload and read-only checks for all clients. Verify commands and ZIP paths in isolation. Compare `pi mcp`, `agy mcp` and `agent mcp` help with official references.
- [ ] Lead with the preview and Agent setup without losing SDK, CLI or limitations. Cover client-specific config merging, project-first and user options, Skills CLI and manual copy, read-only prompts, preflight, diagnostics and recovery. Separate MCP scope from Skill scope.
- [ ] Pass `pnpm docs:check`, `pnpm check:fast --base origin/main` and `pnpm check:ci`. Verify index, workflow and skill through a read-only connection and compare with CLI. Commit only bilingual docs and review evidence.
- [ ] Recheck remotes and worktree. Run `git merge --ff-only feat/headless-authoring` only if main is still an ancestor. Revalidate the result before pushing `origin main` normally and checking the SHA with `git ls-remote origin refs/heads/main`. Stop on failure or divergence; never force push or delete the working branch.
