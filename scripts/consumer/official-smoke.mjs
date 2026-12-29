import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const suites = ['public', 'project-plugin'];
const scenarios = [
	'single',
	'multiple',
	'full',
	'unknown-package',
	'path-conflict',
	'missing-plugin',
	'missing-template',
];

export function checkTrial(scenario, plan, run, facts, report) {
	assert.ok(run.log && !run.timedOut && !facts.failures.includes('inspection_failed'));
	if (['single', 'multiple', 'full'].includes(scenario)) {
		assert.ok(report.ok && report.files.length > 0 && report.digest === run.digest);
		return;
	}
	assert.equal(report.ok, false);
	assert.deepEqual(report.files, []);
	assert.equal(run.exitCode, scenario === 'unknown-package' ? 1 : 0);
	if (scenario === 'unknown-package') {
		assert.equal(run.files.length, 0);
		assert.ok(facts.events.some((event) => event.type === 'error' && event.reason === 'unknown-package'));
	}
	if (scenario === 'path-conflict') {
		assert.equal(run.files.length, 0);
		assert.ok(facts.events.some((e) => e.type === 'error'));
	}
	if (scenario === 'missing-plugin' || scenario === 'missing-template') {
		assert.ok(plan.profile.requiredPlugins.length > 0);
		assert.ok(
			plan.publishPackages.every((name) =>
				facts.events.some((e) => e.type === 'package-end' && e.package === name),
			),
		);
		const loaded = plan.profile.requiredPlugins.every((name) =>
			facts.events.some((e) => e.type === 'plugin-loaded' && e.name === name),
		);
		assert.equal(loaded, scenario === 'missing-template');
		if (loaded) {
			assert.ok(
				plan.outputs.some((o) => o.role === 'code' && o.required) &&
					plan.outputs.some((o) => o.role === 'binder' && o.required),
			);
			assert.ok(report.failures.includes('code_contract'));
			assert.ok(
				plan.outputs.some(
					({ role, path, required }) =>
						required &&
						(role === 'code' || role === 'binder') &&
						report.failures.includes(`code_contract:${role}:${path}`),
				),
			);
		} else {
			assert.ok(report.failures.includes('publisher_events'));
			assert.ok(plan.sharedOutputs.some((file) => report.failures.includes(`missing:code/${file}`)));
		}
	}
}

// Only a preloaded, separately authorized host may provision the isolated fault cases
// and archive private evidence. A profile is an opaque lookup key, never a path or module.
export async function officialSmoke(args, host) {
	assert.ok(args.length === 2 && args[0] === '--profile' && /^[A-Za-z0-9_-]{1,64}$/.test(args[1]));
	assert.ok(process.platform === 'win32' && typeof host?.authorize === 'function');
	const grant = await host.authorize(args[1]);
	assert.ok(grant?.authorized === true && grant.privateEvidenceOutsideProject === true);
	assert.ok(grant.suites.length && grant.suites.every((suite) => suites.includes(suite)));
	const { runPublisher, inspectOutput, verifyOutput } = await import('../../packages/functions/dist/node.js');
	const used = new Set();
	for (const suite of suites) {
		if (!grant.suites.includes(suite)) {
			console.log(`${suite}: NOT RUN`);
			continue;
		}
		for (const scenario of scenarios) {
			const before = await grant.protectedDigest();
			assert.match(before, /^[a-f0-9]{64}$/);
			let run, facts, report;
			try {
				const { plan, sandbox, host } = await grant.prepare(suite, scenario);
				assert.equal(plan.profile.publisher, 'official');
				const workspace = path.dirname(sandbox.logPath).toLowerCase();
				assert.ok(!used.has(workspace));
				used.add(workspace);
				if (scenario === 'full') assert.equal(plan.scope, 'full');
				if (scenario === 'single' || scenario === 'multiple') {
					assert.equal(plan.scope, 'selection');
					assert.ok(
						scenario === 'single' ? plan.publishPackages.length === 1 : plan.publishPackages.length > 1,
					);
				}
				const guard = host.authorized;
				run = await runPublisher(plan, sandbox, {
					authorized: () => host.authorized === guard && (guard === undefined || guard.call(host) === true),
					async acquire() {
						const lease = await host.acquire();
						if (
							typeof lease.inspection?.parseOfficialLog !== 'function' ||
							typeof lease.inspection.expectedCode !== 'function'
						) {
							await lease.release();
							throw new Error('Official smoke requires both independent adapters.');
						}
						return lease;
					},
				});
				facts = await inspectOutput(plan, run);
				report = verifyOutput(plan, run, facts);
				checkTrial(scenario, plan, run, facts, report);
			} finally {
				const after = await grant.protectedDigest();
				assert.equal(await grant.archive({ suite, scenario, before, after, run, facts, report }), true);
				assert.equal(after, before);
			}
			console.log(`${suite}/${scenario}: PASS`);
		}
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		await officialSmoke(process.argv.slice(2), globalThis[Symbol.for('openfairygui.official-smoke')]);
	} catch {
		console.error(
			'Official smoke blocked or failed. Requires a trusted Windows host and --profile <authorized-id>.',
		);
		process.exitCode = 1;
	}
}
