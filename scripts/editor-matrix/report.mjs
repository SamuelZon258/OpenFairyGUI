import { createHash } from 'node:crypto';
import path from 'node:path';
import { isMain, readJson, ROOT } from '../repo-utils.mjs';
import { inventory } from './inventory.mjs';
import { buildMatrix, releaseGaps } from './matrix.mjs';
export { releaseGaps, reviewDigest } from './matrix.mjs';

// Changing the action denominator needs an explicit review, even for an equal-sized replacement.
export function checkCatalogScope(actions) {
	const scope = actions
		.map(({ id, contexts }) => [id, ...contexts.map((c) => `${c.target}/${c.publisher}`).sort()])
		.sort();
	if (
		createHash('sha256').update(JSON.stringify(scope)).digest('hex') !==
		'b376d310e9a893c4441d74df4fa29f6d196ee4960b3da555da31e961874633a2'
	)
		throw new Error('Editor action/context inventory changed; review required release scope');
}

const owners = {
	packageIO: {
		plan: 'P1',
		files: [
			'packages/core/src/io/project-package-reader.ts',
			'packages/core/src/io/project-writer.ts',
			'packages/core/test/write-project-package-metadata.test.ts',
		],
	},
	componentIO: {
		plan: 'P1',
		files: [
			'packages/core/src/io/component-xml-reader.ts',
			'packages/core/src/io/component-xml-writer.ts',
			'packages/core/test/write-project-display.test.ts',
			'packages/core/test/write-project-behavior.test.ts',
		],
	},
	resources: {
		plan: 'P1',
		files: [
			'packages/core/src/uam/preflight/resources.ts',
			'packages/core/src/uam/transaction-uam-apply.ts',
			'packages/core/test/uam-transaction-apply.test.ts',
		],
	},
	moves: {
		plan: 'P1',
		files: [
			'packages/functions/src/resource-move.ts',
			'packages/core/src/uam/preflight/lifecycle.ts',
			'packages/backend/test/save-semantics.integration.test.ts',
		],
	},
	projectPersistence: {
		plan: 'P1',
		files: [
			'packages/backend/src/services/persistence-service.ts',
			'packages/backend/src/services/session-project-writer.ts',
			'packages/backend/test/save-semantics.integration.test.ts',
			'packages/backend/test/unity-persistence.integration.test.ts',
			'packages/backend/test/unity-save-all.integration.test.ts',
		],
	},
	resourceReplacement: {
		plan: 'P1',
		files: [
			'packages/core/src/uam/preflight/resources.ts',
			'packages/core/src/uam/transaction-document-apply.ts',
			'packages/core/test/uam-transaction-apply.test.ts',
			'packages/backend/test/unity-persistence.integration.test.ts',
		],
	},
	settings: {
		plan: 'P1',
		files: ['packages/core/src/uam/preflight/settings.ts', 'packages/core/test/uam-transaction-apply.test.ts'],
	},
	states: {
		plan: 'P2',
		files: ['packages/functions/src/authoring/states.ts', 'packages/functions/test/intent-panel.test.ts'],
	},
	transitions: {
		plan: 'P2',
		files: ['packages/functions/src/authoring/transitions.ts', 'packages/functions/test/intent-panel.test.ts'],
	},
	children: {
		plan: 'P2',
		files: [
			'packages/functions/src/authoring/children.ts',
			'packages/functions/src/authoring/layout.ts',
			'packages/functions/test/intent-layout.test.ts',
		],
	},
	images: {
		plan: 'P2',
		files: ['packages/functions/src/authoring/images.ts', 'packages/functions/test/intent-layout.test.ts'],
	},
	draft: {
		plan: 'P2',
		files: [
			'packages/backend/src/services/authoring-draft.ts',
			'packages/cli/src/commands/author.ts',
			'packages/backend/test/authoring-draft.integration.test.ts',
		],
	},
	commitHistory: {
		plan: 'P3',
		files: [
			'packages/backend/src/node.ts',
			'packages/backend/src/services/commit-journal.ts',
			'packages/backend/src/services/commit-storage.ts',
			'packages/backend/test/unity-history.integration.test.ts',
			'packages/backend/test/commit-journal.integration.test.ts',
		],
	},
	native: {
		plan: 'P3',
		files: [
			'packages/functions/src/publish.ts',
			'packages/functions/src/publish/verify-output.ts',
			'packages/functions/test/publish.test.ts',
			'packages/functions/test/publish-verification.test.ts',
		],
	},
	official: {
		plan: 'P3',
		files: [
			'packages/functions/src/adapters/node/official.ts',
			'packages/functions/src/publish/verify-output.ts',
			'packages/functions/test/publisher-host.test.ts',
			'packages/functions/test/publish-verification.test.ts',
		],
	},
	preview: {
		plan: 'P4',
		files: [
			'packages/backend/src/services/preview-service.ts',
			'packages/functions/src/preview/sample.ts',
			'packages/backend/test/preview.integration.test.ts',
		],
	},
	reuse: {
		plan: 'P5',
		files: [
			'packages/functions/src/authoring/find-reuse.ts',
			'packages/functions/src/authoring/index-project.ts',
			'packages/functions/test/authoring-index.test.ts',
		],
	},
	assets: {
		plan: 'P5',
		files: [
			'packages/functions/src/authoring/assets.ts',
			'packages/backend/src/services/design-intake.ts',
			'packages/backend/test/design-intake.integration.test.ts',
		],
	},
	recipes: {
		plan: 'P5',
		files: ['packages/functions/src/authoring/recipes.ts', 'packages/functions/test/authoring-recipes.test.ts'],
	},
};

// Starting points for the next reproducer and fix, not declarations of support.
function ownerFor({ id, axis, context }, domain) {
	if (axis === 'preview' || id.startsWith('preview.') || id === 'sound.preview') return 'preview';
	if (axis === 'publish' || id.startsWith('publish.')) return context.publisher;
	if (id === 'history.undo' || id === 'history.redo') return 'commitHistory';
	if (axis === 'agent') return 'draft';
	if (id === 'project.save' || id === 'project.saveAll') return 'projectPersistence';
	if (id === 'resource.update.single') return 'resourceReplacement';
	if (id.startsWith('recipe.')) return 'recipes';
	if (/^resource\.(search|duplicate|unused|reference\.find)/.test(id)) return 'reuse';
	if (id === 'component.designImage.set' || id.includes('.import') || id.startsWith('resource.update.'))
		return 'assets';
	const component =
		domain === 'component' || domain === 'interaction' || id.includes('.instance.') || id.startsWith('loader3D.');
	if (axis === 'read' || axis === 'roundTrip') return component ? 'componentIO' : 'packageIO';
	if (id.startsWith('resource.move.') || id.startsWith('resource.reference.')) return 'moves';
	if (id.startsWith('transition.')) return 'transitions';
	if (/^(controller|gear)\./.test(id)) return 'states';
	if (component) return 'children';
	if (id.startsWith('image.')) return 'images';
	if (/^(project|atlas)\./.test(id)) return 'settings';
	return 'resources';
}

function worklist(index, gaps) {
	const domains = new Map(index.actions.map(({ id, domain }) => [id, domain]));
	const pending = (publisher) => ({
		publisher,
		unverifiedUnityScenarios: ['reward-panel', 'reward-popup'],
		gaps: gaps
			.filter((cell) => cell.context.publisher === publisher)
			.map((cell) => ({ ...cell, owner: ownerFor(cell, domains.get(cell.id)) })),
	});
	return {
		version: 1,
		release: 'blocked',
		owners: structuredClone(owners),
		public: pending('native'),
		authorizationRequired: {
			...pending('official'),
			project: {
				status: 'unverified',
				packages: ['single', 'multiple', 'all'],
				faults: [
					'unknown-package',
					'output-file-collision',
					'missing-plugin-dependency',
					'missing-generator-module',
				],
			},
			t3b: 'unverified',
		},
	};
}

export function buildReport(index, evidence) {
	const contexts = new Map();
	for (const action of index.actions) {
		for (const { target, publisher } of action.contexts) {
			contexts.set(`${target}/${publisher}`, { target, publisher });
		}
	}
	const required = [...contexts.keys()].sort().map((key) => contexts.get(key));
	const reviewed = evidence.map((record) => ({ ...record, reviewDigest: record.reviewDigest ?? '' }));
	const matrices = required.map((context) => {
		return { context, ...buildMatrix(index, reviewed, context) };
	});
	const pins = Object.fromEntries(
		Object.keys(index.pins)
			.sort()
			.map((name) => [name, index.pins[name]]),
	);
	return { pins, unmapped: index.unmapped, matrices, worklist: worklist(index, releaseGaps(matrices, required)) };
}

if (isMain(import.meta.url)) {
	try {
		if (process.argv.length !== 3 || process.argv[2] !== '--json')
			throw new Error('Usage: node scripts/editor-matrix/report.mjs --json');
		const index = inventory(ROOT);
		checkCatalogScope(index.actions);
		const report = buildReport(index, readJson(path.join(ROOT, 'agent/editor-matrix/evidence.json')));
		console.log(JSON.stringify(report));
		if (report.unmapped.length) process.exitCode = 1;
	} catch (error) {
		console.error(error.message);
		process.exitCode = 1;
	}
}
