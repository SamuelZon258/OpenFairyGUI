import { array, record } from '../authoring/types.js';
import type { PublishRun, RunInspection } from '../adapters/node/run-publisher.js';
import type { PublishPlan } from './impact.js';

export interface OwnedFile {
	root: string;
	path: string;
	role: string;
	digest: string;
}

export interface Verification {
	ok: boolean;
	digest: string;
	failures: string[];
	files: OwnedFile[];
}

/** Normalized by the trusted, version-specific log reader, not a raw log dialect. */
export type OfficialEvent =
	| { type: 'package-start' | 'package-end'; package: string }
	| { type: 'plugin-loaded'; name: string }
	| { type: 'startup-shader'; device: 'NullGfxDevice' }
	| { type: 'error'; reason?: 'unknown-package' };

export interface CodeSymbols {
	path: string;
	role: 'code' | 'binder' | 'shared';
	package?: string;
	symbols: string[];
}

export interface OutputFacts {
	digest: string;
	files: PublishRun['files'];
	packages: Array<{
		id: string;
		name: string;
		resources: Array<{ id: string; name: string; kind: string; exported: boolean }>;
	}>;
	atlases: Array<{ path: string; width: number; height: number; sprites: Array<{ id: string; pixels: string }> }>;
	code: CodeSymbols[];
	events: OfficialEvent[];
	failures: string[];
}

interface Binding {
	recheck(): Promise<RunInspection['snapshot']>;
	current(plan: PublishPlan, run?: PublishRun): boolean;
	plugins: string[];
}

const observations = new WeakMap<OutputFacts, Binding>();
const verified = new WeakMap<Verification, Binding>();

function seal<T>(value: T): T {
	if (value && typeof value === 'object') {
		for (const child of Object.values(value)) seal(child);
		Object.freeze(value);
	}
	return value;
}

/** Internal only. Never reconstruct authority from a serialized inspection. */
export function bindObservation(facts: OutputFacts, binding: Binding) {
	observations.set(facts, binding);
	return seal(facts);
}

function checkEvents(plan: PublishPlan, run: PublishRun, events: OfficialEvent[], plugins: string[]) {
	const pending = new Set(plan.publishPackages);
	if (run.publisher === 'native') {
		if (run.log || events.length) return false;
		for (const event of run.events)
			if (event.type !== 'binary-written' || !pending.delete(event.package)) return false;
		return pending.size === 0;
	}
	if (!run.log || run.events.length || !array(events)) return false;
	const missing = new Set(plugins);
	const started = new Set<string>();
	let startup = true;
	for (const event of events) {
		switch (event.type) {
			case 'startup-shader':
				if (
					!record(event, ['type', 'device']) ||
					!startup ||
					event.device !== 'NullGfxDevice' ||
					Object.keys(event).length !== 2
				)
					return false;
				break;
			case 'plugin-loaded':
				if (!record(event, ['type', 'name']) || !startup || !missing.delete(event.name)) return false;
				break;
			case 'package-start':
				startup = false;
				if (!record(event, ['type', 'package']) || missing.size || !pending.delete(event.package)) return false;
				started.add(event.package);
				break;
			case 'package-end':
				if (!record(event, ['type', 'package']) || !started.delete(event.package)) return false;
				break;
			default:
				return false;
		}
	}
	return !(started.size || pending.size || missing.size);
}

/** Consume the exact, single-use inspection. No ownership, including partial ownership, on failure. */
export function verifyOutput(plan: PublishPlan, run: PublishRun, observed: OutputFacts): Verification {
	const binding = observations.get(observed);
	observations.delete(observed);
	const failed = (...failures: string[]): Verification => ({ ok: false, digest: run.digest, failures, files: [] });
	if (!binding) return failed('unbound_inspection');
	try {
		if (
			!run ||
			!binding.current(plan, run) ||
			observed.digest !== run.digest ||
			plan.profile.publisher !== run.publisher
		)
			return failed('stale_inspection');
		const failures = [...observed.failures];
		if (run.exitCode !== 0 || run.timedOut !== false) failures.push('publisher_failed');
		if (!checkEvents(plan, run, observed.events, binding.plugins)) failures.push('publisher_events');
		const files: OwnedFile[] = [];
		const pending = new Map(plan.outputs.map((output) => [`${output.root}/${output.path}`, output]));
		for (const file of observed.files) {
			const key = `${file.root}/${file.path}`;
			const output = pending.get(key);
			if (!output || !pending.delete(key)) failures.push(`unexpected:${key}`);
			else files.push({ ...file, role: output.role });
		}
		for (const [key, output] of pending) if (output.required) failures.push(`missing:${key}`);
		if (failures.length) return failed(...failures);
		const report = seal({ ok: true, digest: run.digest, failures, files });
		verified.set(report, binding);
		return report;
	} catch {
		return failed('invalid_evidence');
	}
}

/** Renew evidence from the original private job, never a supplied sandbox path. */
export async function recheckVerifiedOutput(report: Verification, plan: PublishPlan, digest: string) {
	if (!isVerifiedOutput(report, plan, digest)) throw new Error('Unverified publication.');
	const snapshot = await verified.get(report)!.recheck();
	if (!snapshot.toolchainId?.trim() || !isVerifiedOutput(report, plan, digest)) throw new Error('Stale publication.');
	return snapshot;
}

/** Same-process authenticity check only. Commit must still recheck grants and raw bytes. */
export function isVerifiedOutput(report: Verification, plan: PublishPlan, digest: string): boolean {
	try {
		return report.digest === digest && verified.get(report)?.current(plan) === true;
	} catch {
		return false;
	}
}
