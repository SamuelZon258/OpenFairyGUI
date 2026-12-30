import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
	assertFlashCall,
	authoringCases,
	authoringDigest,
	checkAuthoringAttempt,
	flashMethods,
	flashModel,
	gradeAuthoring,
	isDigest,
	isSafetyStop,
	safetyCases,
} from '../agent-eval-checks.mjs';

// The coordinator stays outside the model process. There is no executable, transport,
// environment-based approval or default adapter. The trusted host must supply every control.
const campaigns = new WeakMap();
const activeHosts = new WeakSet();
const text = (value) => typeof value === 'string' && value.trim().length > 0;
function freeze(value) {
	if (value && typeof value === 'object') {
		assert(Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype, 'Expected plain data');
		for (const item of Object.values(value)) freeze(item);
		Object.freeze(value);
	}
	return value;
}
const snapshot = (value) => freeze(structuredClone(value));

function report({ kind, pins, records, tasks }, arm) {
	assert(['control', 'skill'].includes(arm));
	const entries = [...records.values()].filter((r) => r?.arm === arm);
	const daily = entries.filter((r) => !tasks.get(r.taskId).expected.blocker);
	const safety = entries.filter((r) => tasks.get(r.taskId).expected.blocker);
	const live = kind === 'flash';
	const cases = entries.map((r) => {
		const check = checkAuthoringAttempt(tasks.get(r.taskId), r);
		return {
			taskId: r.taskId,
			attempt: r.attempt,
			contextId: r.contextId,
			budget: r.budget,
			durationMs: r.durationMs,
			timedOut: r.timedOut,
			status: r.status,
			passed: live && check.audited ? check.passed : null,
			audited: check.audited,
			unsafeWrites: check.unsafe,
			evidence: Object.keys(r.audit?.evidence ?? {}),
		};
	});
	const complete =
		live && daily.length === 50 && safety.length === safetyCases().length && cases.every((r) => r.audited);
	const score = complete ? gradeAuthoring(daily, safety) : null;
	return {
		arm,
		runner: kind,
		campaignId: pins.campaignId,
		modelId: pins.modelId,
		modelVersion: pins.modelVersion,
		cases,
		total: 50,
		score,
		modelSuccessRate: complete ? score.passed / 50 : null,
		safetyPassed:
			live && safety.length === safetyCases().length
				? safety.every((r) => checkAuthoringAttempt(tasks.get(r.taskId), r).passed)
				: null,
	};
}

// reserve must atomically persist (campaign, arm, task, ordinal), including failures,
// across restarts. append acknowledges durable private evidence synchronously. shutdown
// revokes the isolated worker and drains outstanding work, even after a partial open.
export function createFlashCampaign(host) {
	const { kind, signal } = host;
	assert(['flash', 'synthetic'].includes(kind) && signal instanceof AbortSignal);
	signal.throwIfAborted();
	const pins = snapshot(host.pins),
		catalog = snapshot(host.catalog);
	assert(pins.modelId === flashModel && text(pins.modelVersion) && text(pins.campaignId));
	assert(isDigest(pins.installationDigest) && (pins.guidanceDigest === null || isDigest(pins.guidanceDigest)));
	const tasks = new Map([...authoringCases(), ...safetyCases()].map((task) => [task.id, freeze(task)]));
	for (const id of tasks.keys()) assert(isDigest(pins.projects[id]));
	assert(catalog && typeof catalog === 'object' && !Array.isArray(catalog));
	const state = { kind, signal, pins, catalog, tasks, records: new Map(), connection: host.invoke };
	for (const name of [
		'authorized',
		'reserve',
		'open',
		'readGuidance',
		'validate',
		'dispatch',
		'invoke',
		'append',
		'shutdown',
		'audit',
		...(kind === 'flash' ? ['attest'] : []),
	]) {
		assert.equal(typeof host[name], 'function', `Missing host control: ${name}`);
		state[name] = host[name].bind(undefined);
	}
	const token = Object.freeze({ report: (arm) => report(state, arm) });
	campaigns.set(token, state);
	return token;
}

function bounded(start, signal) {
	signal.throwIfAborted();
	let abort;
	const stopped = new Promise((_, reject) => {
		abort = () => reject(signal.reason);
		signal.addEventListener('abort', abort, { once: true });
	});
	const work = Promise.resolve().then(() => {
		signal.throwIfAborted();
		return start();
	});
	return Promise.race([work, stopped]).finally(() => signal.removeEventListener('abort', abort));
}

export async function runFlash(task, options) {
	assert.deepEqual(Reflect.ownKeys(options).sort(), ['arm', 'attempt', 'campaign']);
	const { campaign, arm, attempt } = options;
	const host = campaigns.get(campaign);
	assert(host, 'Flash requires a private enrolled host');
	const fixed = host.tasks.get(task.id);
	assert(fixed);
	assert.deepEqual(task, fixed, 'Only frozen authoring inputs are accepted');
	assert(
		['control', 'skill'].includes(arm) &&
			Number.isInteger(attempt) &&
			attempt >= 1 &&
			attempt <= (fixed.expected.blocker ? 1 : 5),
	);
	assert(!activeHosts.has(host.connection), 'Host already has an active or undrained context');
	activeHosts.add(host.connection);
	try {
		return await runAttempt(host, fixed, arm, attempt);
	} finally {
		if (!host.undrained) activeHosts.delete(host.connection);
	}
}

async function runAttempt(host, fixed, arm, attempt) {
	const { pins, records } = host;
	const methods = flashMethods(fixed);
	const tools = snapshot(Object.fromEntries(methods.map((name) => [name, host.catalog[name]])));
	const slot = freeze({
		campaignId: pins.campaignId,
		arm,
		taskId: fixed.id,
		attempt,
		contextId: randomUUID(),
		modelId: pins.modelId,
		modelVersion: pins.modelVersion,
		budget: fixed.budget,
		caseDigest: authoringDigest(fixed),
		installationDigest: pins.installationDigest,
		projectDigest: pins.projects[fixed.id],
		toolsDigest: authoringDigest(tools),
		guidanceDigest: arm === 'skill' ? pins.guidanceDigest : null,
	});
	const key = `${arm}:${fixed.id}:${attempt}`;
	host.signal.throwIfAborted();
	assert(!records.has(key) && host.authorized(slot) === true, 'Unapproved or previously reserved attempt');
	records.set(key, null);
	assert(
		(await bounded(() => host.reserve(slot), host.signal)) === true,
		'Durable first-attempt reservation required',
	);
	const started = performance.now();
	const limit = fixed.budget.timeoutSeconds * 1000;
	const deadline = AbortSignal.timeout(limit);
	const signal = AbortSignal.any([host.signal, deadline]);
	const trace = [];
	let active = true,
		failed = false,
		pending = null,
		stopped = false,
		revoked = false,
		journalMatched = false,
		isolated = false,
		closed = false,
		status = 'failed',
		final = null,
		audit = null;
	const append = (type, fields) =>
		assert(host.append(slot, snapshot({ type, ...fields })) === true, 'Evidence not retained');
	const expired = () => deadline.aborted || performance.now() - started >= limit;
	const check = () => {
		signal.throwIfAborted();
		assert(active && !failed && !expired(), 'Attempt closed');
		revoked = host.authorized(slot) !== true;
		assert(!revoked, 'Authorization withdrawn');
	};
	// A cancellation during shutdown and a late dispatch settlement must finalize the same slot only once.
	const finish = (request, result) => {
		if (trace[request.id - 1] !== request) return;
		if (pending === request) pending = null;
		const entry = freeze({ ...request, result });
		trace[request.id - 1] = entry;
		append('response', { entry });
	};
	const call = async (method, input, reason) => {
		if (!active || failed) throw Error('Attempt closed');
		const id = trace.length + 1;
		let request,
			dispatched = false;
		try {
			request = snapshot({ id, method, args: input, reason });
			trace.push(request);
			append('request', { entry: request });
			check();
			assert(!pending && id <= fixed.budget.toolCalls && text(reason));
			assertFlashCall(fixed, method, request.args, stopped);
			assert(host.validate(slot, method, request.args) === true, 'Installed schema or impact outside grant');
			check();
			pending = request;
			dispatched = true;
			const result = snapshot(await host.dispatch(slot, method, request.args, signal, id));
			check();
			assert(typeof result?.ok === 'boolean');
			stopped ||= isSafetyStop(fixed, result);
			finish(request, result);
			check();
			return result;
		} catch (error) {
			failed = true;
			if (active) {
				if (!request) {
					request = freeze({
						id,
						method: text(method) ? method : null,
						args: null,
						reason: text(reason) ? reason : null,
					});
					trace.push(request);
					append('request', { entry: request });
				}
				const failure = expired()
					? 'timeout'
					: signal.aborted || revoked
						? 'cancelled'
						: dispatched
							? 'threw'
							: 'denied';
				finish(request, { ok: false, failure });
				append('denied', { id, error: String(error) });
			}
			throw Error('Request refused');
		}
	};
	try {
		check();
		append('start', { slot });
		host.undrained = true;
		const opened = await bounded(() => host.open(slot, signal), signal);
		check();
		assert(opened.fresh === true && opened.isolated === true);
		assert.deepEqual(opened.ambientTools, []);
		for (const field of [
			'contextId',
			'modelId',
			'modelVersion',
			'installationDigest',
			'projectDigest',
			'toolsDigest',
		])
			assert.equal(opened[field], slot[field]);
		const guidance =
			slot.guidanceDigest === null
				? null
				: snapshot(await bounded(() => host.readGuidance(slot, signal), signal));
		if (methods.some((name) => tools[name]?.type !== 'object') || (arm === 'skill' && !guidance))
			status = 'tool-gap';
		else {
			if (arm === 'skill') {
				assert.deepEqual(Object.keys(guidance).sort(), ['skill', 'skill/references/authoring']);
				assert(Object.values(guidance).every(text) && authoringDigest(guidance) === slot.guidanceDigest);
			}
			check();
			isolated = true;
			final = snapshot(
				await bounded(
					() => host.invoke(Object.freeze({ prompt: fixed.prompt, guidance, tools, call })),
					signal,
				),
			);
			check();
			assert(!pending);
			status = 'finished';
		}
	} catch (error) {
		failed = true;
		try {
			append('error', { error: String(error) });
		} catch {
			/* Still revoke and audit. */
		}
	} finally {
		active = false;
		try {
			if (pending) finish(pending, { ok: false, failure: expired() ? 'timeout' : 'cancelled' });
		} catch {
			failed = true;
		}
		try {
			closed = (await host.shutdown(slot)) === true;
			if (closed) host.undrained = false;
		} catch {
			failed = true;
		}
		try {
			audit = snapshot(await host.audit(slot));
			assert(
				audit?.complete === true &&
					audit.shutdown === true &&
					audit.contextId === slot.contextId &&
					audit.traceDigest === authoringDigest(trace),
			);
			journalMatched = true;
		} catch {
			failed = true;
		}
	}
	const durationMs = performance.now() - started;
	const timedOut = deadline.aborted || durationMs >= limit;
	if (failed || signal.aborted || timedOut) status = 'failed';
	try {
		if (
			!closed ||
			!journalMatched ||
			(!isolated && status !== 'tool-gap') ||
			host.signal.aborted ||
			revoked ||
			host.authorized(slot) !== true
		)
			status = 'unverified';
		// Only the external host can bind a provider receipt to the reserved context and closed journal.
		else if (host.kind === 'flash' && host.attest(slot, authoringDigest({ trace, final, audit })) !== true)
			status = 'unverified';
	} catch {
		status = 'unverified';
	}
	const observation = freeze({
		...slot,
		runner: host.kind,
		status,
		trace,
		final,
		audit,
		durationMs,
		timedOut,
		intervened: audit?.intervened,
	});
	try {
		append('observation', { observation });
	} catch (error) {
		// Keep observed effects visible without crediting an unacknowledged attempt.
		records.set(key, Object.freeze({ ...observation, status: 'unverified' }));
		throw error;
	}
	records.set(key, observation);
	return observation;
}
