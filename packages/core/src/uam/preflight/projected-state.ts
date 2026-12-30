import { type UamPackage, type UamProject, UAM_SUPPORTED_TRANSACTION_SCOPE } from '../model.js';
import { normalizeUamProject } from '../normalize.js';
import { collectUiReferences, imageFileHint, imageReferenceError } from '../reference-validation.js';
import { checkHighResolutionMoves, matchesResourceName, resolveUrl } from '../resource-move.js';
import { validateUamProject } from '../validate.js';
import {
	UamTransactionError,
	type UamTransactionOperation,
	type UamTransactionSupportIssue,
} from '../transaction-contracts.js';
import {
	findDisplayNodeSpecWithPath,
	findResourceSpec,
	referencesImage,
	imageNodeHistory,
	isDisplayListRewriteOperation,
	isLifecycleOperation,
	isResourceLifecycleOperation,
	isUamNativeOperation,
} from '../transaction-shared.js';
import { applyUamNativeOperations } from '../transaction-uam-apply.js';
import { pushSupportIssue } from './support.js';
import { describeValue } from './values.js';

interface ProjectedResourceReferenceIssue {
	key: string;
	path: string;
	message: string;
	displayUrl?: string;
}

function findUiResource(project: UamProject, value: string) {
	if (!value.startsWith('ui://')) return null;
	const reference = value.slice(5);
	const slashIndex = reference.indexOf('/');
	if (slashIndex >= 0) {
		const packageKey = reference.slice(0, slashIndex);
		const resourceKey = reference.slice(slashIndex + 1);
		const pkg = project.packages.find((candidate) => candidate.id === packageKey || candidate.name === packageKey);
		return pkg?.resources.find((resource) => matchesResourceName(resource, resourceKey)) ?? null;
	}
	const pkg = [...project.packages]
		.sort((left, right) => right.id.length - left.id.length)
		.find((candidate) => reference.startsWith(candidate.id));
	return pkg?.resources.find((resource) => resource.id === reference.slice(pkg.id.length)) ?? null;
}

function collectProjectedResourceReferenceIssues(
	project: UamProject,
	checkName?: (key: string, path: string, url: string) => void,
): ProjectedResourceReferenceIssue[] {
	const issues: ProjectedResourceReferenceIssue[] = [];
	const findResource = (packageId: string, resourceId: string) =>
		project.packages.find((pkg) => pkg.id === packageId)?.resources.find((resource) => resource.id === resourceId);
	const pushMissing = (
		key: string,
		path: string,
		packageId: string,
		resourceId: string,
		expectedKinds: readonly UamPackage['resources'][number]['kind'][],
	) => {
		const target = findResource(packageId, resourceId);
		if (target && expectedKinds.includes(target.kind)) return;
		issues.push({
			key,
			path,
			message: `Resource reference "${describeValue(packageId)}/${describeValue(resourceId)}" must target ${expectedKinds.join(' or ')}.`,
		});
	};
	const pushMissingUi = (
		key: string,
		path: string,
		value: unknown,
		expectedKinds: readonly UamPackage['resources'][number]['kind'][],
		source?: 'displayProps',
	) => {
		// Non-string values are reported by model validation.
		if (typeof value !== 'string' || !value.startsWith('ui://')) return;
		if (value.includes('/', 5)) checkName?.(key, path, value);
		const target = findUiResource(project, value);
		if (target && expectedKinds.includes(target.kind)) return;
		issues.push({
			key,
			path,
			message: `Resource reference "${describeValue(value)}" must target ${expectedKinds.join(' or ')}.`,
			displayUrl: source === 'displayProps' ? value : undefined,
		});
	};
	const componentKinds = ['component'] as const;
	const visualKinds = ['image', 'movieClip', 'component', 'spine', 'dragonBones'] as const;
	const binaryKinds = ['image', 'sound', 'misc', 'swf', 'font', 'movieClip', 'spine', 'dragonBones'] as const;
	const resourceKinds = UAM_SUPPORTED_TRANSACTION_SCOPE.resourceKinds;

	for (const pkg of project.packages) {
		for (const resource of pkg.resources) {
			if (resource.kind === 'font') {
				const textureId = describeValue(resource.metadata?.textureId ?? '');
				if (textureId) {
					pushMissing(
						`${describeValue(pkg.id)}/${describeValue(resource.id)}/metadata.textureId`,
						`packages.${describeValue(pkg.id)}.resources.${describeValue(resource.id)}.metadata.textureId`,
						pkg.id,
						textureId,
						['image'],
					);
				}
			}
			if (resource.kind === 'spine' || resource.kind === 'dragonBones') {
				const requireIds = Array.isArray(resource.metadata?.requireIds)
					? resource.metadata.requireIds.filter((value): value is string => typeof value === 'string')
					: [];
				for (const [requireIndex, requireId] of requireIds.entries()) {
					pushMissing(
						`${describeValue(pkg.id)}/${describeValue(resource.id)}/metadata.requireIds/${describeValue(requireId)}`,
						`packages.${describeValue(pkg.id)}.resources.${describeValue(resource.id)}.metadata.requireIds.${requireIndex}`,
						pkg.id,
						requireId,
						binaryKinds,
					);
				}
			}
			if (resource.kind !== 'component') continue;
			const componentPath = `packages.${describeValue(pkg.id)}.resources.${describeValue(resource.id)}.component`;
			const componentRefs = [
				['vtScrollBarRes', resource.component.properties.vtScrollBarRes],
				['hzScrollBarRes', resource.component.properties.hzScrollBarRes],
				['headerRes', resource.component.properties.headerRes],
				['footerRes', resource.component.properties.footerRes],
				['dropdown', resource.component.properties.dropdown],
			] as const;
			for (const [field, value] of componentRefs) {
				pushMissingUi(
					`${describeValue(pkg.id)}/${describeValue(resource.id)}/properties/${field}`,
					`${componentPath}.properties.${field}`,
					value,
					componentKinds,
				);
			}
			pushMissingUi(
				`${describeValue(pkg.id)}/${describeValue(resource.id)}/properties/sound`,
				`${componentPath}.properties.sound`,
				resource.component.properties.sound,
				['sound'],
			);
			pushMissingUi(
				`${describeValue(pkg.id)}/${describeValue(resource.id)}/properties/designImage`,
				`${componentPath}.properties.designImage`,
				resource.component.properties.designImage,
				['image'],
			);
			for (const field of ['showSound', 'hideSound'] as const) {
				pushMissingUi(
					`${describeValue(pkg.id)}/${describeValue(resource.id)}/properties/${field}`,
					`${componentPath}.properties.${field}`,
					resource.component.properties[field],
					['sound'],
				);
			}
			for (const node of resource.component.displayList) {
				const nodeKey = `${describeValue(pkg.id)}/${describeValue(resource.id)}/${describeValue(node.id)}`;
				const nodePath = `packages.${describeValue(pkg.id)}.resources.${describeValue(resource.id)}.component.displayList.${describeValue(node.id)}`;
				if (node.kind === 'movieClip' && node.resource.resourceId) {
					pushMissing(
						`${nodeKey}/resource`,
						`${nodePath}.resource`,
						node.resource.packageId || pkg.id,
						node.resource.resourceId,
						['movieClip'],
					);
				} else if (node.kind === 'component' && node.resource.resourceId) {
					pushMissing(
						`${nodeKey}/resource`,
						`${nodePath}.resource`,
						node.resource.packageId || pkg.id,
						node.resource.resourceId,
						componentKinds,
					);
				} else if ('packageId' in node && 'src' in node && node.src) {
					pushMissing(
						`${nodeKey}/src`,
						`${nodePath}.src`,
						node.packageId || pkg.id,
						node.src,
						componentKinds,
					);
				}
				if (node.kind === 'text' || node.kind === 'richText' || node.kind === 'textInput') {
					pushMissingUi(`${nodeKey}/font`, `${nodePath}.font`, node.font, ['font'], 'displayProps');
					// Match legacy occurrences by URL, not position: reordering is harmless, duplication is not.
					const occurrences = new Map<string, number>();
					for (const [referenceIndex, reference] of collectUiReferences(node.text).entries()) {
						const occurrence = (occurrences.get(reference) ?? 0) + 1;
						occurrences.set(reference, occurrence);
						pushMissingUi(
							`${nodeKey}/text/${occurrence}/${reference}`,
							`${nodePath}.text.${referenceIndex}`,
							reference,
							resourceKinds,
							'displayProps',
						);
					}
				}
				if (node.kind === 'loader' || node.kind === 'loader3D') {
					pushMissingUi(`${nodeKey}/url`, `${nodePath}.url`, node.url, visualKinds, 'displayProps');
				}
				if (node.kind === 'list' || node.kind === 'tree') {
					const listRefs = [
						['defaultItem', node.defaultItem],
						['src', node.src],
						['vtScrollBarRes', node.vtScrollBarRes],
						['hzScrollBarRes', node.hzScrollBarRes],
						['headerRes', node.headerRes],
						['footerRes', node.footerRes],
					] as const;
					for (const [field, value] of listRefs) {
						pushMissingUi(
							`${nodeKey}/${field}`,
							`${nodePath}.${field}`,
							value,
							componentKinds,
							'displayProps',
						);
					}
					for (const [itemIndex, item] of node.listItems.entries()) {
						pushMissingUi(
							`${nodeKey}/items/${itemIndex}/url`,
							`${nodePath}.listItems.${itemIndex}.url`,
							item.url ?? '',
							componentKinds,
							'displayProps',
						);
						pushMissingUi(
							`${nodeKey}/items/${itemIndex}/icon`,
							`${nodePath}.listItems.${itemIndex}.icon`,
							item.icon ?? '',
							visualKinds,
							'displayProps',
						);
						pushMissingUi(
							`${nodeKey}/items/${itemIndex}/selectedIcon`,
							`${nodePath}.listItems.${itemIndex}.selectedIcon`,
							item.selectedIcon ?? '',
							visualKinds,
							'displayProps',
						);
					}
				}
				if (node.kind === 'component' && node.instanceProperties) {
					const instance = node.instanceProperties;
					if ('icon' in instance) {
						pushMissingUi(
							`${nodeKey}/instance/icon`,
							`${nodePath}.instanceProperties.icon`,
							instance.icon,
							visualKinds,
						);
					}
					if (instance.extensionType === 'Button') {
						pushMissingUi(
							`${nodeKey}/instance/selectedIcon`,
							`${nodePath}.instanceProperties.selectedIcon`,
							instance.selectedIcon,
							visualKinds,
						);
					}
					if (
						instance.extensionType === 'Button' ||
						instance.extensionType === 'Label' ||
						instance.extensionType === 'ComboBox' ||
						instance.extensionType === 'ProgressBar'
					) {
						pushMissingUi(
							`${nodeKey}/instance/sound`,
							`${nodePath}.instanceProperties.sound`,
							instance.sound,
							['sound'],
						);
					}
					if (instance.extensionType === 'ComboBox') {
						for (const [itemIndex, item] of instance.items.entries()) {
							pushMissingUi(
								`${nodeKey}/instance/items/${itemIndex}/icon`,
								`${nodePath}.instanceProperties.items.${itemIndex}.icon`,
								item.icon ?? '',
								visualKinds,
							);
						}
					}
				}
				if ('icon' in node) {
					pushMissingUi(`${nodeKey}/icon`, `${nodePath}.icon`, node.icon, visualKinds);
				}
				if ('selectedIcon' in node) {
					pushMissingUi(
						`${nodeKey}/selectedIcon`,
						`${nodePath}.selectedIcon`,
						node.selectedIcon,
						visualKinds,
					);
				}
				if ('icons' in node) {
					for (const [iconIndex, icon] of node.icons.entries()) {
						pushMissingUi(
							`${nodeKey}/icons/${iconIndex}`,
							`${nodePath}.icons.${iconIndex}`,
							icon,
							visualKinds,
						);
					}
				}
				if ('sound' in node) {
					pushMissingUi(`${nodeKey}/sound`, `${nodePath}.sound`, node.sound, ['sound']);
				}
				for (const [gearIndex, gear] of node.gears.entries()) {
					for (const [referenceIndex, reference] of collectUiReferences(gear).entries()) {
						pushMissingUi(
							`${nodeKey}/gears/${gear.kind}/${gear.controllerName}/${reference}`,
							`${nodePath}.gears.${gearIndex}.${referenceIndex}`,
							reference,
							resourceKinds,
						);
					}
				}
			}
			for (const [transitionIndex, transition] of resource.component.transitions.entries()) {
				for (const [itemIndex, item] of transition.items.entries()) {
					for (const [field, value] of [
						['startValue', item.startValue],
						['endValue', item.endValue],
					] as const) {
						for (const [referenceIndex, reference] of collectUiReferences(value).entries()) {
							pushMissingUi(
								`${describeValue(pkg.id)}/${describeValue(resource.id)}/transitions/${transition.name}/${itemIndex}/${field}/${reference}`,
								`${componentPath}.transitions.${transitionIndex}.items.${itemIndex}.${field}.${referenceIndex}`,
								reference,
								resourceKinds,
							);
						}
					}
				}
			}
		}
	}
	return issues;
}

function groupUpdateSelector(operation: UamTransactionOperation) {
	return operation.kind === 'setDisplayNodeProps' && operation.props.group !== undefined ? operation.selector : null;
}

function collectTouchedGroupPaths(project: UamProject, operations: UamTransactionOperation[]): Set<string> {
	const paths = new Set<string>();
	for (const operation of operations) {
		const selector = groupUpdateSelector(operation);
		if (!selector) continue;
		const found = findDisplayNodeSpecWithPath(project, selector);
		if (found) paths.add(`${found.path}.group`);
	}
	return paths;
}

function validateProjectedImages(
	baseline: UamProject,
	project: UamProject,
	operations: UamTransactionOperation[],
	issues: UamTransactionSupportIssue[],
): void {
	for (const pkg of project.packages) {
		for (const resource of pkg.resources) {
			if (resource.kind !== 'component') continue;
			for (const node of resource.component.displayList) {
				if (node.kind !== 'image' || (!node.resource.resourceId && !node.resource.packageId)) continue;
				let message = imageReferenceError(project, pkg, resource, node);
				if (!message && !node.fileName) continue;
				const packageId = node.resource.packageId || pkg.id;
				const target = { packageId, resourceId: node.resource.resourceId };
				const selector = { packageId: pkg.id, componentResourceId: resource.id, displayNodeId: node.id };
				const { previous, previousOwnerId, touched } = imageNodeHistory(baseline, operations, selector);
				const unchanged = referencesImage(previous, previousOwnerId, target);
				// Old fileName hints can be stale even in editor-authored projects. Never use them for lookup.
				if (!message && node.fileName && !(unchanged && previous.fileName === node.fileName)) {
					const image = findResourceSpec(project, target);
					if (image?.kind === 'image' && node.fileName !== imageFileHint(image)) {
						message = `Image reference "${packageId}/${target.resourceId}" has an inconsistent fileName hint.`;
					}
				}
				if (!message) continue;
				// Preserve the preflight exemption for an untouched, already-missing local target only.
				if (
					unchanged &&
					!touched &&
					previousOwnerId === pkg.id &&
					packageId === pkg.id &&
					!operations.some((op) => op.kind === 'addPackage' && op.package.id === pkg.id) &&
					!findResourceSpec(baseline, target) &&
					!findResourceSpec(project, target)
				)
					continue;
				pushSupportIssue(
					issues,
					'invalid_resource_reference',
					`packages.${pkg.id}.resources.${resource.id}.component.displayList.${node.id}.resource`,
					message,
				);
			}
		}
	}
}

function updatesDisplayUiReferences(operation: UamTransactionOperation): boolean {
	if (operation.kind !== 'setDisplayNodeProps') return false;
	const { props } = operation;
	return (
		props.font !== undefined ||
		props.text !== undefined ||
		props.textProperties !== undefined ||
		props.loaderProperties !== undefined ||
		props.loader3DProperties !== undefined ||
		props.listProperties !== undefined
	);
}

function validateNewResourceReferenceIssues(
	baseline: UamProject,
	projected: UamProject,
	issues: UamTransactionSupportIssue[],
	scope: 'all' | 'displayUrls',
	renames: Extract<UamTransactionOperation, { kind: 'renameResource' }>[] = [],
): void {
	const original = normalizeUamProject(baseline);
	const names = new Map<string, string>();
	const remember = (key: string, _path: string, url: string) => names.set(key, url);
	const baselineIssues = new Map(
		collectProjectedResourceReferenceIssues(original, renames.length ? remember : undefined).map((issue) => [
			issue.key,
			issue,
		]),
	);
	function checkName(key: string, path: string, url: string) {
		const slash = url.indexOf('/', 5);
		const prefix = url.slice(5, slash);
		const name = url.slice(slash + 1);
		const affected = renames.some(({ selector }) =>
			[original, projected].some((state) => {
				const pkg = state.packages.find((item) => item.id === selector.packageId);
				const item = findResourceSpec(state, selector);
				return item && (prefix === pkg?.id || prefix === pkg?.name) && matchesResourceName(item, name);
			}),
		);
		if (!affected) return;
		try {
			const next = resolveUrl(projected, url);
			if (names.get(key) !== url) return;
			const previous = resolveUrl(original, url);
			if (previous.pkg.id === next.pkg.id && previous.resource.id === next.resource.id) return;
		} catch {
			// A missing or ambiguous name cannot prove a stable binding.
		}
		pushSupportIssue(
			issues,
			'invalid_resource_reference',
			path,
			`Cannot preserve resource identity for "${describeValue(url)}".`,
		);
	}
	for (const issue of collectProjectedResourceReferenceIssues(projected, renames.length ? checkName : undefined)) {
		if (scope === 'displayUrls' && issue.displayUrl === undefined) continue;
		const previous = baselineIssues.get(issue.key);
		if (!previous || previous.displayUrl !== issue.displayUrl)
			pushSupportIssue(issues, 'invalid_resource_reference', issue.path, issue.message);
	}
}

export function validateProjectedState(
	project: UamProject,
	operations: UamTransactionOperation[],
	issues: UamTransactionSupportIssue[],
): void {
	if (issues.length > 0 || !operations.every(isUamNativeOperation)) return;
	let projected: UamProject;
	try {
		projected = applyUamNativeOperations(project, operations);
	} catch (error) {
		pushSupportIssue(
			issues,
			'projection_failed',
			'operations',
			`Cannot project transaction: ${error instanceof Error ? error.message : String(error)}`,
			error instanceof UamTransactionError
				? { operationIndex: error.opIndex, operationId: error.opId, operationKind: error.opKind }
				: {},
		);
		return;
	}
	validateProjectedImages(project, projected, operations, issues);
	const baselineValidationIssues = new Set(
		validateUamProject(normalizeUamProject(project)).map((issue) => `${issue.path}\0${issue.message}`),
	);
	const touchedGroupPaths = collectTouchedGroupPaths(projected, operations);
	for (const issue of validateUamProject(projected)) {
		if (baselineValidationIssues.has(`${issue.path}\0${issue.message}`) && !touchedGroupPaths.has(issue.path))
			continue;
		pushSupportIssue(
			issues,
			issue.path.endsWith('.group') ? 'invalid_group_reference' : 'invalid_resource_payload',
			issue.path,
			issue.message,
		);
	}
	if (
		operations.some(isLifecycleOperation) ||
		operations.some(isResourceLifecycleOperation) ||
		operations.some(isDisplayListRewriteOperation) ||
		operations.some(
			(operation) =>
				operation.kind === 'setDisplayNodeProps' && operation.props.componentInstanceProperties !== undefined,
		) ||
		operations.some(
			(operation) => operation.kind === 'setComponentProps' && operation.props.properties !== undefined,
		)
	) {
		validateNewResourceReferenceIssues(project, projected, issues, 'all');
	} else if (operations.some(updatesDisplayUiReferences)) {
		validateNewResourceReferenceIssues(project, projected, issues, 'displayUrls');
	}
}

export function validateProjectedGroupState(
	project: UamProject,
	operations: UamTransactionOperation[],
	issues: UamTransactionSupportIssue[],
): void {
	if (issues.length > 0 || operations.every(isUamNativeOperation)) return;
	const hasRename = operations.some((op) => op.kind === 'renameResource');
	const relevantOperations = operations.filter(
		(operation) =>
			isLifecycleOperation(operation) ||
			isResourceLifecycleOperation(operation) ||
			isDisplayListRewriteOperation(operation) ||
			operation.kind === 'setDisplayNodeProps' ||
			operation.kind === 'setComponentProps' ||
			operation.kind === 'updatePackageSettings' ||
			operation.kind === 'updateProjectSettings' ||
			operation.kind === 'setResourceExported' ||
			operation.kind === 'renameResource' ||
			operation.kind === 'moveResource' ||
			(hasRename &&
				(operation.kind === 'addTransition' ||
					operation.kind === 'updateTransition' ||
					operation.kind === 'removeTransition' ||
					operation.kind === 'addLookGear' ||
					operation.kind === 'updateLookGear' ||
					operation.kind === 'removeLookGear' ||
					operation.kind === 'addGear' ||
					operation.kind === 'updateGear' ||
					operation.kind === 'removeGear')),
	);
	let projected: UamProject;
	try {
		projected =
			relevantOperations.length === 0
				? normalizeUamProject(project)
				: applyUamNativeOperations(project, relevantOperations);
		checkHighResolutionMoves(
			project,
			projected,
			operations.filter((op) => op.kind === 'moveResource'),
		);
	} catch (error) {
		pushSupportIssue(
			issues,
			'projection_failed',
			'operations',
			`Cannot project transaction: ${error instanceof Error ? error.message : String(error)}`,
			error instanceof UamTransactionError
				? {
						operationIndex:
							error.opIndex === undefined
								? undefined
								: operations.indexOf(relevantOperations[error.opIndex]),
						operationId: error.opId,
						operationKind: error.opKind,
					}
				: {},
		);
		return;
	}
	validateProjectedImages(project, projected, operations, issues);
	if (
		operations.some(
			(operation) =>
				operation.kind === 'renameResource' &&
				findResourceSpec(projected, operation.selector)?.kind === 'image',
		)
	) {
		validateNewResourceReferenceIssues(
			project,
			projected,
			issues,
			'all',
			operations.filter((op) => op.kind === 'renameResource'),
		);
	} else if (operations.some(updatesDisplayUiReferences)) {
		validateNewResourceReferenceIssues(project, projected, issues, 'displayUrls');
	}
	for (const issue of validateUamProject(projected)) {
		if (!issue.path.endsWith('.group')) continue;
		pushSupportIssue(issues, 'invalid_group_reference', issue.path, issue.message);
	}
}
