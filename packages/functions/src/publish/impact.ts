import { type Document, type Package, ProjectType } from '@openfairygui/core';
import { materializeUamProject, validatePublishSettings, type UamProject } from '@openfairygui/core/uam';
import { blocker } from '../authoring/resolve.js';
import { array, type Blocker } from '../authoring/types.js';
import { buildCodegenClasses, normalizeTypeName } from '../codegen-model.js';
import { resolveCodeGenerationSettings, supportsCodeGenerationLane } from '../codegen-settings.js';
import { resolvePublishFileName, resolvePublishOptions } from './options.js';
import { collectPackagePublishContext, isImageResource, isMovieClipResource } from './package-context.js';
import {
	isPublishPath,
	isPublishSegment,
	parsePublishProfile,
	type OutputRule,
	type PublishProfile,
} from './profile.js';
import { visitComponentReferences } from './resource-references.js';

export interface PlannedOutput {
	root: 'resource' | 'code';
	path: string;
	role: OutputRule['role'];
	package?: string;
	required: boolean;
}

export interface PublishPlan {
	profile: PublishProfile;
	scope: 'none' | 'selection' | 'full' | 'unknown';
	loadPackages: string[];
	publishPackages: string[];
	sharedOutputs: string[];
	fullProposal: string[];
	/** Source identities, not a prediction of atlas page count. */
	atlasInputs: string[];
	/** Declared expectations, not evidence of generation or ownership. */
	outputs: PlannedOutput[];
	blockers: Blocker[];
}

function impact(doc: Document, changed: string[], branch: string) {
	const root = doc.getRoot();
	const packages = root.listPackages();
	const settings = root.getSettings().publish;
	const byId = new Set(packages.map((pkg) => pkg.getId()));
	const byName = new Map(packages.map((pkg) => [pkg.getName(), pkg]));
	if (!packages.length || byId.size !== packages.length || byName.size !== packages.length) return;
	const dependencies = new Map<Package, Set<Package>>();
	const consumers = new Map<string, Set<string>>();
	const identities = new Map<string, Package>();
	const aliases = new Map<string, string>();
	const inactive = new Set<string>();
	const atlases = new Map<Package, string[]>();
	const key = (pkg: Package, id: string) => `${pkg.getId()}/${id}`;
	for (const pkg of packages) {
		if (
			![pkg.getName(), pkg.getId(), pkg.getPublishName() || pkg.getName()].every(isPublishSegment) ||
			pkg.getName().startsWith('-')
		)
			return;
		const context = collectPackagePublishContext(pkg, {
			projectType: root.getProjectType(),
			includeBranches: (settings?.branchProcessing ?? 0) === 0,
			activeBranch: branch,
			includeHighResolution: settings?.includeHighResolution ?? 0,
		});
		const inputs: string[] = [];
		const excluded = new Set(pkg.getSourceAtlasSettings().excludedResourceIds);
		for (const item of pkg.listResources()) {
			const id = item.getId();
			const identity = key(pkg, id);
			if (!isPublishSegment(id) || id === 'package.xml' || identities.has(identity)) return;
			if (excluded.has(id)) continue;
			identities.set(identity, pkg);
			const effective = context.effectiveResourceIds.get(id);
			if (effective && effective !== id) {
				aliases.set(identity, key(pkg, effective));
				inactive.add(key(pkg, effective));
			}
			if (!context.includeBranches && item.getBranch() && item.getBranch() !== branch) inactive.add(identity);
			// With bundled branches the binary retains distinct IDs, but a consumer of the
			// base resource can still bind any variant selected by the runtime.
			if (context.includeBranches && !item.getBranch()) {
				for (const [i, variant] of item.getBranchItemIds().entries()) {
					if (!variant) continue;
					const linked = pkg.getResourceById(variant);
					if (
						!linked ||
						linked.getBranch() !== pkg.listBranchNames()[i] ||
						linked.propertyType !== item.propertyType ||
						linked.getName() !== item.getName() ||
						linked.getPath() !== item.getPath() ||
						aliases.has(key(pkg, variant))
					)
						return;
					aliases.set(key(pkg, variant), identity);
				}
			}
			if (context.publishedResourceIds.has(id) && (isImageResource(item) || isMovieClipResource(item)))
				inputs.push(identity);
		}
		atlases.set(pkg, inputs);
		dependencies.set(pkg, new Set());
	}
	for (const pkg of packages) {
		for (const component of pkg.listComponents()) {
			const owner = key(pkg, component.getId());
			if (!identities.has(owner) || inactive.has(owner)) continue;
			visitComponentReferences(doc, pkg, component, (packageId, id) => {
				const ref = `${packageId}/${id}`;
				const dependency = identities.get(ref);
				if (!dependency || (dependency !== pkg && !dependency.getResourceById(id)?.getExported()))
					throw new Error('Unresolved publish reference');
				dependencies.get(pkg)!.add(dependency);
				const target = aliases.get(ref) ?? ref;
				const users = consumers.get(target) ?? new Set<string>();
				users.add(aliases.get(owner) ?? owner);
				consumers.set(target, users);
			});
		}
	}
	const rebuild = new Set<Package>();
	const changedTypes = new Set<string>();
	for (const token of changed) {
		if (token === '*' && changed.length === 1) {
			for (const pkg of packages) rebuild.add(pkg);
		} else if (byName.has(token)) {
			const pkg = byName.get(token)!;
			rebuild.add(pkg);
			for (const [id, owner] of identities) if (owner === pkg) changedTypes.add(aliases.get(id) ?? id);
		} else {
			const type = token.startsWith('type:');
			const ref = type ? token.slice(5) : token;
			const pkg = identities.get(ref);
			if (!pkg) return;
			const resource = pkg.getResourceById(ref.split('/')[1]);
			if (!resource || (type && !resource.getExported()) || inactive.has(ref)) return;
			rebuild.add(pkg);
			if (type) changedTypes.add(aliases.get(ref) ?? ref);
		}
	}
	for (const type of changedTypes)
		for (const consumer of consumers.get(type) ?? []) {
			changedTypes.add(consumer);
			rebuild.add(identities.get(consumer)!);
		}
	const load = new Set(rebuild);
	for (const pkg of load) for (const dep of dependencies.get(pkg)!) load.add(dep);
	return { rebuild, load, atlases };
}

function declareOutputs(doc: Document, pkg: Package, inputs: string[], plan: PublishPlan) {
	const { profile, blockers } = plan;
	const name = pkg.getName();
	const publishName = pkg.getPublishName() || name;
	const rules = profile.outputs.filter(
		(rule) => rule.owner === 'package' && (!rule.packages || rule.packages.includes(name)),
	);
	const settings = resolveCodeGenerationSettings(doc);
	const generated = settings.allowGenCode && pkg.getGenCode();
	const native = profile.publisher === 'native' && !profile.requiredPlugins.length;
	const required = (role: OutputRule['role']) => {
		if (!rules.some((r) => r.role === role && r.required))
			blockers.push(
				blocker('output_required', `${name}/${role}`, 'Declare the required output role for this package.'),
			);
	};
	required('resource');
	if (inputs.length) required('atlas');
	const classes: string[] = [];
	const codePaths: string[] = [];
	if (generated) {
		required('binder');
		if (native) {
			if (!supportsCodeGenerationLane(doc, settings.codeType))
				blockers.push(blocker('codegen_unsupported', name, 'Select a supported code generation target.'));
			const packageFolderName = normalizeTypeName(name) || 'Package';
			const binderClassName = `${packageFolderName}Binder`;
			const code = buildCodegenClasses(doc, pkg, {
				settings,
				packageFolderName,
				binderClassName,
				packageNamespace: packageFolderName,
				outputDir: '',
			});
			for (const c of code) classes.push(c.encodedClassName);
			const ext = doc.getRoot().getProjectType() === ProjectType.Unity ? 'cs' : 'ts';
			for (const symbol of [binderClassName, ...classes]) codePaths.push(`${packageFolderName}/${symbol}.${ext}`);
		}
		if (!native || classes.length) required('code');
	} else if (rules.some((r) => r.required && (r.role === 'code' || r.role === 'binder')))
		blockers.push(blocker('codegen_disabled', name, 'Enable required package and global code generation.'));
	const binary = resolvePublishFileName(publishName, resolvePublishOptions(doc).fileExtension);
	for (const rule of rules) {
		const { role, template, required } = rule;
		const root = role === 'resource' || role === 'atlas' ? 'resource' : 'code';
		if (root === 'code' && !generated) continue;
		if (role === 'atlas' && !inputs.length) continue;
		const perClass = template.includes('{component}');
		if (perClass && !native)
			blockers.push(
				blocker(
					'output_unverified',
					name,
					'Use exact plugin or official output declarations, not native class names.',
				),
			);
		for (const symbol of perClass ? classes : ['']) {
			const path = template
				.replaceAll('{package}', () => name)
				.replaceAll('{publishName}', () => publishName)
				.replaceAll('{component}', () => symbol);
			plan.outputs.push({ role, root, path, package: name, required });
		}
	}
	const expected = plan.outputs.filter((o) => o.package === name && o.required);
	if (
		(profile.publisher === 'native' && !expected.some((o) => o.role === 'resource' && o.path === binary)) ||
		codePaths.some((path, i) => !expected.some((o) => o.path === path && o.role === (i ? 'code' : 'binder')))
	)
		blockers.push(
			blocker('output_unverified', name, 'Map the binary and generated files to the selected publisher.'),
		);
}

/** Only trusted before/after evidence may classify changes as content-only or exported API changes. */
export function planPublish(project: UamProject, changed: string[], profile: PublishProfile): PublishPlan {
	const parsed = parsePublishProfile(profile);
	const blockers = parsed.blockers;
	const plan: PublishPlan = {
		profile: parsed.profile ?? profile,
		scope: 'unknown',
		loadPackages: [],
		publishPackages: [],
		sharedOutputs: [],
		fullProposal: [],
		outputs: [],
		atlasInputs: [],
		blockers,
	};
	if (!parsed.profile) return plan;
	const { branch, target, publisher } = profile;
	if (ProjectType[project.projectType] !== target)
		blockers.push(blocker('target_mismatch', 'target', 'Select the saved project target.'));
	const issues = validatePublishSettings(project);
	for (const issue of issues) blockers.push(blocker(issue.code, issue.path, issue.message));
	if (issues.length) return plan;
	const mode = project.settings.publish?.branchProcessing ?? 0;
	if (
		![0, 1].includes(mode) ||
		new Set(project.branches).size !== project.branches.length ||
		(branch && (mode !== 1 || !project.branches.includes(branch)))
	)
		blockers.push(
			blocker('branch_ambiguous', 'branch', 'Select a unique branch and compatible branch processing mode.'),
		);
	if (branch && publisher === 'official')
		blockers.push(blocker('branch_unverified', 'branch', 'Only the default official branch is verified.'));
	for (const name of [...(profile.packages ?? []), ...profile.outputs.flatMap((o) => o.packages ?? [])])
		if (!project.packages.some((pkg) => pkg.name === name))
			blockers.push(blocker('package_unknown', name, 'Select existing packages.'));
	if (array(changed) && !changed.length) {
		plan.scope = 'none';
		return plan;
	}
	const unknown = (): PublishPlan => {
		blockers.push(
			blocker(
				'scope_unknown',
				'changed',
				'Resolve the identities or independently authorize a new full request.',
			),
		);
		return {
			profile: plan.profile,
			scope: 'unknown',
			loadPackages: [],
			publishPackages: [],
			sharedOutputs: [],
			outputs: [],
			atlasInputs: [],
			fullProposal: project.packages.map((pkg) => pkg.name).sort(),
			blockers,
		};
	};
	if (!array(changed) || !changed.every((token) => typeof token === 'string')) return unknown();
	try {
		const doc = materializeUamProject(project);
		const graph = impact(doc, changed, branch);
		if (!graph) return unknown();
		plan.scope = changed[0] === '*' ? 'full' : 'selection';
		plan.publishPackages = [...graph.rebuild].map((pkg) => pkg.getName()).sort();
		plan.loadPackages = [...graph.load].map((pkg) => pkg.getName()).sort();
		const destinations: PlannedOutput[] = [];
		for (const pkg of doc.getRoot().listPackages()) {
			const name = pkg.getName();
			const inputs = graph.atlases.get(pkg)!;
			if (!graph.rebuild.has(pkg)) {
				// Reserve unselected destinations without requiring a rebuild or emitting expectations for them.
				declareOutputs(doc, pkg, inputs, { ...plan, outputs: destinations, blockers: [] });
				continue;
			}
			if (profile.packages && !profile.packages.includes(name))
				blockers.push(
					blocker('package_not_allowed', name, 'Authorize all required rebuilds in the project policy.'),
				);
			plan.atlasInputs.push(...inputs);
			declareOutputs(doc, pkg, inputs, plan);
		}
		plan.atlasInputs.sort();
		for (const rule of profile.outputs)
			if (rule.role === 'shared') {
				if (
					rule.required &&
					(project.settings.publish?.codeGeneration?.allowGenCode === false ||
						(publisher === 'native' && !profile.requiredPlugins.length))
				)
					blockers.push(
						blocker('codegen_disabled', 'shared', 'Enable a generator for the declared shared file.'),
					);
				plan.outputs.push({ role: 'shared', root: 'code', path: rule.template, required: rule.required });
				plan.sharedOutputs.push(rule.template);
			}
		plan.sharedOutputs.sort();
		const paths = new Set<string>();
		for (const output of [...destinations, ...plan.outputs]) {
			const path = `${output.root}/${output.path}`.toLowerCase();
			if (!isPublishPath(output.path))
				blockers.push(blocker('output_unverified', output.role, 'Use portable relative output names.'));
			if (paths.has(path))
				blockers.push(blocker('output_collision', output.role, 'Assign distinct output paths.'));
			paths.add(path);
		}
		for (const path of paths)
			if (path.split('/').some((_, i, parts) => paths.has(parts.slice(0, i).join('/'))))
				blockers.push(blocker('output_collision', 'outputs', 'Do not use a file as an output directory.'));
		return plan;
	} catch {
		return unknown();
	}
}
