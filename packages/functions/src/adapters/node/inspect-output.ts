import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { liftDocumentToUamProject, type UamProject } from '@openfairygui/core/uam';
import type { CodeContract, ExpectedCode } from '../../publish/code-contract.js';
import { planPublish, type PublishPlan } from '../../publish/impact.js';
import { bindObservation, type OfficialEvent, type OutputFacts } from '../../publish/verify-output.js';
import { inspectPackage } from './inspect-package.js';
import { hash, inventory, reader, takeInspection, type PublishRun, type RunInspection } from './run-publisher.js';

export interface OutputInspection {
	/** Renew read-only isolation over this exact job. current must track revocation and snapshot freshness even after release. */
	acquire(): Promise<{ current(): boolean; release(): Promise<void> }>;
	/** Independent project contract, invoked before dispatch. Never use a publisher's own manifest. */
	expectedCode?(candidate: UamProject, plan: PublishPlan): ExpectedCode[];
	/** Parse the entire raw 6.1.4 log. Reject unknown diagnostics; do not decide acceptance. */
	parseOfficialLog?(bytes: Uint8Array): OfficialEvent[];
}

function inspectCode({ path, role, package: owner, text, symbols }: CodeContract, artifacts: Artifacts) {
	const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

	const raw = artifacts.claim(role, path, owner);
	const actual = decoder.decode(raw).replaceAll('\r\n', '\n');
	if (
		!actual.trim() ||
		actual !== text.replaceAll('\r\n', '\n') ||
		!symbols.length ||
		symbols.some((symbol) => !symbol.trim() || !actual.includes(symbol))
	)
		throw new Error('code');
	artifacts.facts.code.push({ path, role, package: owner, symbols });
}

export interface Artifacts {
	references: Array<{ packageId: string; id: string; foreign: boolean }>;
	facts: OutputFacts;
	claim(role: PublishPlan['outputs'][number]['role'], file: string, owner?: string): Buffer;
}

async function observe(plan: PublishPlan, run: PublishRun, binding: RunInspection, facts: OutputFacts) {
	const { snapshot, parseOfficialLog, expectedCode } = binding;
	const { sandbox, baseline, profile, changed } = snapshot;
	const before = await inventory(sandbox, baseline, plan);
	if (!isDeepStrictEqual(before.files, run.files) || !isDeepStrictEqual(before.log, run.log))
		throw new Error('inventory');
	facts.files = before.files;
	const source = await reader(path.dirname(sandbox.projectPath), before.sources).readDetailed(sandbox.projectPath, {
		hydrateResourceBytes: true,
	});
	if (!source.complete || !source.document || source.diagnostics.some((d) => d.severity === 'error'))
		throw new Error('source');
	const document = source.document;
	const candidate = liftDocumentToUamProject(document);
	if (!isDeepStrictEqual(planPublish(candidate, changed, profile), plan)) throw new Error('plan');
	const packages = plan.publishPackages.map((name) => document.getRoot().getPackage(name)!);
	if (profile.publisher === 'official') {
		if (!before.log || !parseOfficialLog) throw new Error('official_log');
		const raw = await fs.readFile(sandbox.logPath);
		if (!raw.length || hash(raw) !== before.log.digest) throw new Error('official_log');
		facts.events = structuredClone(parseOfficialLog(raw));
	}
	const remaining = new Map<string, Buffer>();
	for (const file of facts.files) {
		const bytes = await fs.readFile(
			path.join(file.root === 'code' ? sandbox.codeRoot : sandbox.resourceRoot, file.path),
		);
		if (!bytes.length || hash(bytes) !== file.digest) throw new Error('file_digest');
		remaining.set(`${file.root}/${file.path}`, bytes);
	}
	// A name decoded from a binary or proposed by a plugin contract never becomes an open path.
	const artifacts: Artifacts = {
		references: [],
		facts,
		claim(role, file, owner) {
			const output = plan.outputs.find((o) => o.role === role && o.path === file && o.package === owner);
			const key = `${output?.root}/${file}`;
			const bytes = remaining.get(key);
			if (!output || !bytes || !remaining.delete(key)) throw new Error('unmatched_output');
			return bytes;
		},
	};
	for (const pkg of packages) {
		try {
			await inspectPackage(document, pkg, candidate.packages.find((p) => p.id === pkg.getId())!, plan, artifacts);
		} catch {
			facts.failures.push(`package:${pkg.getName()}`);
		}
	}
	// A selected package must resolve from independently decoded bytes. A load-only
	// dependency can establish only an expected exported destination, never ownership.
	const available = new Map<string, boolean>();
	for (const pkg of facts.packages)
		for (const resource of pkg.resources) available.set(`${pkg.id}/${resource.id}`, resource.exported);
	for (const { packageId, id } of plan.resources) {
		const name = document.getRoot().getPackageById(packageId)!.getName();
		if (plan.loadPackages.includes(name) && !plan.publishPackages.includes(name))
			available.set(`${packageId}/${id}`, true);
	}
	for (const { packageId, id, foreign } of artifacts.references) {
		const exported = available.get(`${packageId}/${id}`);
		if (exported === undefined || (foreign && !exported)) {
			facts.failures.push('unresolved_reference');
			break;
		}
	}
	for (const file of expectedCode) {
		try {
			inspectCode(file, artifacts);
		} catch {
			facts.failures.push(`code_contract:${file.role}:${file.path}`);
		}
		const { url, package: owner } = file;
		if (
			url &&
			!artifacts.facts.packages.some(
				(pkg) =>
					pkg.name === owner &&
					pkg.resources.some((item) => item.kind === 'component' && url === 'ui://' + pkg.id + item.id),
			)
		)
			facts.failures.push('unpublished_code_url');
	}
	if (facts.failures.some((failure) => failure.startsWith('code_contract:') || failure === 'unpublished_code_url'))
		facts.failures.push('code_contract');
	for (const key of remaining.keys()) facts.failures.push(`unclaimed:${key}`);
	if (!isDeepStrictEqual(before, await inventory(sandbox, baseline, plan))) throw new Error('inventory');
}

/** Read only a fresh, host-confined run, never caller-nominated files or simulated wire facts. */
export async function inspectOutput(plan: PublishPlan, run: PublishRun): Promise<OutputFacts> {
	const facts: OutputFacts = {
		digest: run.digest,
		files: [],
		events: [],
		packages: [],
		atlases: [],
		code: [],
		failures: [],
	};
	const binding = takeInspection(run);
	try {
		if (!binding?.matches(plan, run)) throw new Error('unbound');
		const lease = await binding.acquire();
		const current = (requested: PublishPlan, execution?: PublishRun) =>
			lease.current() === true && binding.matches(requested, execution);
		try {
			if (!current(plan, run)) throw new Error('expired');
			await observe(binding.plan, run, binding, facts);
		} finally {
			await lease.release();
		}
		if (!current(plan, run)) throw new Error('expired');
		return bindObservation(facts, {
			current,
			plugins: binding.snapshot.plugins.map((plugin) => plugin.name),
			async recheck() {
				const { snapshot } = binding;
				const actual = await inventory(snapshot.sandbox, snapshot.baseline, binding.plan);
				if (!isDeepStrictEqual(actual.files, run.files) || !isDeepStrictEqual(actual.log, run.log))
					throw new Error('Stale output.');
				return structuredClone(snapshot);
			},
		});
	} catch {
		facts.failures.push('inspection_failed');
		return facts;
	}
}
