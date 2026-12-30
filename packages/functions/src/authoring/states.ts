import { EaseType, ObjectPropID } from '@openfairygui/core';
import type {
	UamColorGearValue,
	UamComponentModel,
	UamComponentSelector,
	UamControllerModel,
	UamDisplayNode,
	UamGearBinding,
	UamGearPageState,
	UamLookGearValue,
	UamTextGearBinding,
} from '@openfairygui/core/uam';
import {
	componentDefinition,
	nativeMember,
	titleColorSource,
	behaviorContext,
	blocker,
	finishBehaviors,
	type BehaviorContext,
} from './resolve.js';
import { name, projectDecimal, record, stableBehaviorName, xmlString, type EditPlan, type States } from './types.js';

interface NodeStates {
	text: Map<string, string>;
	color: Map<string, UamColorGearValue>;
	look: Map<string, Partial<UamLookGearValue>>;
	display: Map<string, boolean>;
}

function hasTitle({ project, owner }: BehaviorContext, node: UamDisplayNode) {
	if (project && owner)
		return nativeMember(project, componentDefinition(project, owner.scope.packageId, node), 'title');
	return node.kind === 'component'
		? !!node.instanceProperties && 'title' in node.instanceProperties
		: 'title' in node;
}

function collectPage(
	context: BehaviorContext,
	pageId: string,
	values: States[string][string],
	nodes: Map<UamDisplayNode, NodeStates>,
) {
	for (const [key, value] of Object.entries(values)) {
		const dot = key.lastIndexOf('.');
		const field = key.slice(dot + 1);
		const invalid = () =>
			context.plan.blockers.push(
				blocker('invalid_property', key, 'Use a compatible title, text, look or visible value.'),
			);
		if (
			dot < 1 ||
			!['text', 'title', 'titleColor', 'visible', 'grayed', 'touchable', 'rotation', 'alpha'].includes(field)
		) {
			invalid();
			continue;
		}
		const node = context.target(key.slice(0, dot));
		if (!node) continue;
		if (node.kind === 'group' && (node.advanced !== true || field !== 'visible')) {
			context.plan.blockers.push(
				blocker('invalid_property', key, 'Group states require an advanced group and support only visible.'),
			);
			continue;
		}
		let edits = nodes.get(node);
		if (!edits) {
			edits = { text: new Map(), color: new Map(), look: new Map(), display: new Map() };
			nodes.set(node, edits);
		}
		const duplicate = () =>
			context.plan.blockers.push(
				blocker('intent_conflict', key, 'Specify a property once per page, by name or ID.'),
			);
		if (field === 'titleColor') {
			// GButton implements Color through its title text field. An overlay alone cannot prove this forwarding.
			const source =
				context.project &&
				context.owner &&
				componentDefinition(context.project, context.owner.scope.packageId, node)?.resource;
			const title = titleColorSource(source);
			const overridden =
				node.kind === 'component' &&
				node.propertyOverrides?.some(
					(p) =>
						p.target === 'title' &&
						(p.propertyId === ObjectPropID.Color || p.propertyId === ObjectPropID.OutlineColor),
				);
			if (!title || overridden || typeof value !== 'string' || !/^#[a-f0-9]{6}$/i.test(value)) {
				context.plan.blockers.push(
					blocker(
						'invalid_property',
						key,
						'Use #RRGGBB on a Button with a unique plain title and no competing title color Gear or track.',
					),
				);
			} else if (edits.color.has(pageId)) duplicate();
			else edits.color.set(pageId, { color: value, outlineColor: title.strokeColor });
		} else if (field === 'text' || field === 'title') {
			const compatible =
				field === 'title' ? hasTitle(context, node) : ['text', 'richText', 'textInput'].includes(node.kind);
			if (typeof compatible !== 'boolean') context.plan.blockers.push(compatible);
			else if (!xmlString(value) || !compatible) invalid();
			else if (value.includes('|'))
				context.plan.blockers.push(
					blocker('invalid_property', key, 'Remove |, the native text gear delimiter.'),
				);
			else if (edits.text.has(pageId)) duplicate();
			else edits.text.set(pageId, value);
		} else if (field === 'visible') {
			if (typeof value !== 'boolean') invalid();
			else if (edits.display.has(pageId)) duplicate();
			else edits.display.set(pageId, value);
		} else {
			const change = edits.look.get(pageId) ?? {};
			if (Object.hasOwn(change, field)) duplicate();
			else if ((field === 'grayed' || field === 'touchable') && typeof value === 'boolean') change[field] = value;
			else if (field === 'rotation' && projectDecimal(value)) change.rotation = value;
			else if (field === 'alpha' && projectDecimal(value) && value >= 0 && value <= 1) change.alpha = value;
			else if (field === 'rotation' || field === 'alpha') {
				context.plan.blockers.push(
					blocker('invalid_property', key, 'Use at most two decimal places and alpha in [0,1].'),
				);
				continue;
			} else {
				invalid();
				continue;
			}
			edits.look.set(pageId, change);
		}
	}
}

function mergeStates<T, V>(
	states: UamGearPageState<T>[],
	changes: Map<string, V>,
	update: (value: T | null, change: V) => T,
) {
	const merged = [...states];
	const indices = new Map(states.map((state, index) => [state.pageId, index]));
	for (const [pageId, change] of changes) {
		const index = indices.get(pageId) ?? merged.length;
		const previous = merged[index]?.value ?? null;
		const value = update(previous, change);
		if (previous !== value) merged[index] = { pageId, value };
	}
	return merged.some((state, index) => state !== states[index]) ? merged : states;
}

function mergeGear(
	node: UamDisplayNode,
	controller: UamControllerModel,
	kind: keyof NodeStates,
	edits: NodeStates,
	old?: UamGearBinding,
): UamGearBinding | undefined {
	const base = { name: '', controllerName: controller.name };
	const common = {
		...base,
		condition: '',
		positionsInPercent: false,
		tween: false,
		tweenDuration: 0.3,
		tweenDelay: 0,
		easeType: EaseType.QuadOut,
		customEasePath: '',
		defaultValue: null,
	};
	if (kind === 'text') {
		const gear = old?.kind === 'text' ? old : { ...common, kind, states: [] };
		const states = mergeStates(gear.states, edits.text, (value, text) => (value?.text === text ? value : { text }));
		return gear.states === states ? gear : { ...gear, states };
	}
	if (kind === 'color') {
		const gear = old?.kind === 'color' ? old : { ...common, kind, states: [] };
		const states = mergeStates(gear.states, edits.color, (value, change) => {
			if (value && value.color.toLowerCase() === change.color.toLowerCase()) return value;
			// A missing state inherits the default or source; an explicit null outline encodes black.
			const effective = value ?? gear.defaultValue ?? change;
			return { color: change.color, outlineColor: effective.outlineColor };
		});
		return gear.states === states ? gear : { ...gear, states };
	}
	if (kind === 'look') {
		const gear = old?.kind === 'look' ? old : { ...common, kind, states: [] };
		const { alpha, rotation, grayed, touchable } = node;
		const states = mergeStates(gear.states, edits.look, (value, change) => {
			const merged = { ...(value ?? gear.defaultValue ?? { alpha, rotation, grayed, touchable }), ...change };
			return value &&
				value.alpha === merged.alpha &&
				value.rotation === merged.rotation &&
				value.grayed === merged.grayed &&
				value.touchable === merged.touchable
				? value
				: merged;
		});
		return gear.states === states ? gear : { ...gear, states };
	}
	// Native GearDisplay treats an empty list as all pages. It cannot make a hidden owner visible.
	const gear = old?.kind === 'display' ? old : undefined;
	const original = gear?.visibleOnPageIds.length ? gear.visibleOnPageIds : controller.pages.map((p) => p.id);
	const ids = new Set(original);
	for (const [id, visible] of edits.display) {
		if (visible) ids.add(id);
		else ids.delete(id);
	}
	if (!ids.size || !node.visible) return;
	if (gear && original.length === ids.size && original.every((id) => ids.has(id))) return gear;
	return { ...(gear ?? base), kind, visibleOnPageIds: [...ids] };
}

function stableTextGear(gear: UamTextGearBinding): boolean {
	// The writer skips null states and joins the rest into one attribute. Tabs and LF are
	// escaped before the reader trims the outer edges; CR becomes LF even inside a value.
	const values = gear.states.flatMap(({ value }) => (value === null ? [] : [value.text])).join('|');
	const lossy = /\r|^[^\S\t\n]|[^\S\t\n]$/u;
	return !lossy.test(values) && !lossy.test(gear.defaultValue?.text ?? '');
}

function appendGears(
	context: BehaviorContext,
	controller: UamControllerModel,
	nodes: Map<UamDisplayNode, NodeStates>,
	claimed: Map<UamDisplayNode, Set<string>>,
) {
	const { owner, plan } = context;
	if (!owner) return;
	for (const [node, edits] of nodes) {
		const kinds = claimed.get(node) ?? new Set<string>();
		claimed.set(node, kinds);
		for (const kind of ['display', 'look', 'color', 'text'] as const) {
			if (!edits[kind].size) continue;
			const target = `#${node.id}.${kind}`;
			const matches = node.gears.filter(
				(gear) => gear.kind === kind || (kind === 'display' && gear.kind === 'display2'),
			);
			const old = matches[0];
			if (
				kinds.has(kind) ||
				matches.length > 1 ||
				(old && (old.controllerName !== controller.name || old.kind !== kind))
			) {
				plan.blockers.push(
					blocker(
						'gear_conflict',
						target,
						'Use one controller per gear and resolve existing bindings explicitly.',
					),
				);
				continue;
			}
			kinds.add(kind);
			if (old) {
				const ids = 'states' in old ? old.states.map((s) => s.pageId) : old.visibleOnPageIds;
				if (new Set(ids).size !== ids.length) {
					plan.blockers.push(blocker('ambiguous', target, 'Resolve duplicate gear page IDs.'));
					continue;
				}
			}
			const gear = mergeGear(node, controller, kind, edits, old);
			if (!gear)
				plan.blockers.push(
					blocker('intent_conflict', target, 'Use a visible owner and at least one visible page.'),
				);
			else if (gear.kind === 'text' && !stableTextGear(gear))
				plan.blockers.push(
					blocker(
						'invalid_property',
						target,
						'Remove CR or outer padding from the joined text values and default to preserve them on reopen.',
					),
				);
			else if (gear !== old)
				plan.operations.push({
					kind: old ? 'updateGear' : 'addGear',
					selector: { ...owner.scope, displayNodeId: node.id, kind, controllerName: controller.name },
					gear,
				});
		}
	}
}

export function appendStates(context: BehaviorContext, states: States) {
	const { owner, plan } = context;
	const invalid = (target: string) =>
		plan.blockers.push(
			blocker(
				'invalid_property',
				target,
				'Supply named controllers and comma-free page names with plain property data.',
			),
		);
	if (!record(states)) {
		invalid('states');
		return;
	}
	const claimed = new Map<UamDisplayNode, Set<string>>();
	for (const [controllerName, pages] of Object.entries(states)) {
		if (!stableBehaviorName(controllerName, owner?.component.controllers)) {
			plan.blockers.push(
				blocker(
					'invalid_property',
					controllerName,
					'Choose a distinct controller name without CR or outer whitespace.',
				),
			);
			continue;
		}
		if (!record(pages) || !Object.keys(pages).length) {
			invalid(controllerName);
			continue;
		}
		const controllers = owner?.component.controllers ?? [];
		const matches = controllers.filter((c) => c.name === controllerName);
		const parent = `${owner?.scope.packageId}/${owner?.scope.componentResourceId}`;
		if (matches.length > 1) {
			plan.blockers.push(
				blocker(
					'ambiguous',
					controllerName,
					'Use a unique controller name.',
					controllers.flatMap((c, index) =>
						c.name === controllerName
							? [
									`${parent}/controllers[${index}] ${c.name} (${c.pages.length} pages, ${c.actions.length} actions)`,
								]
							: [],
					),
				),
			);
			continue;
		}
		const existing = matches[0];
		const controller: UamControllerModel = existing
			? { ...existing, pages: [...existing.pages] }
			: {
					name: controllerName,
					selectedIndex: 0,
					autoRadioGroupDepth: false,
					alias: '',
					exported: true,
					homePageType: 'default',
					homePage: '',
					pages: [],
					actions: [],
				};
		const ids = new Set<string>();
		const invalidIds = new Set<string>();
		for (const { id } of controller.pages) {
			if (!id || ids.has(id)) invalidIds.add(id);
			ids.add(id);
		}
		const pageCandidate = (page: UamControllerModel['pages'][number], index: number) =>
			`${parent}/${controllerName}/pages[${index}] ${page.name} (#${page.id})`;
		if (invalidIds.size) {
			plan.blockers.push(
				blocker(
					'ambiguous',
					controllerName,
					'Resolve invalid or duplicate page IDs.',
					controller.pages.flatMap((p, index) => (invalidIds.has(p.id) ? [pageCandidate(p, index)] : [])),
				),
			);
			continue;
		}
		let nextId = 0;
		const nodes = new Map<UamDisplayNode, NodeStates>();
		for (const [pageName, values] of Object.entries(pages)) {
			if (!name(pageName) || pageName.includes(',') || !record(values)) {
				invalid(`${controllerName}.${pageName}`);
				continue;
			}
			const pagesByName = controller.pages.filter((p) => p.name === pageName);
			if (pagesByName.length > 1) {
				plan.blockers.push(
					blocker(
						'ambiguous',
						`${controllerName}.${pageName}`,
						'Use a unique page name.',
						controller.pages.flatMap((p, index) => (p.name === pageName ? [pageCandidate(p, index)] : [])),
					),
				);
				continue;
			}
			let page = pagesByName[0];
			if (!page) {
				while (ids.has(String(nextId))) nextId++;
				page = { id: String(nextId++), name: pageName, remark: '' };
				controller.pages.push(page);
			}
			collectPage(context, page.id, values, nodes);
		}
		// The pages attribute starts with an ID. Only its final name touches the trimmed end.
		const lossy = controller.pages.find(
			(page, index) =>
				page.name.includes('\r') ||
				(index === controller.pages.length - 1 && page.name.trimEnd() !== page.name),
		);
		if (lossy)
			plan.blockers.push(
				blocker(
					'invalid_property',
					`${controllerName}.${lossy.name}`,
					'Remove CR from page names and trailing whitespace from the final page name.',
				),
			);
		if (owner && existing?.pages.length !== controller.pages.length)
			plan.operations.push({
				kind: existing ? 'updateController' : 'addController',
				selector: { ...owner.scope, controllerName },
				controller,
			});
		appendGears(context, controller, nodes, claimed);
	}
}

/** Compile page-local overrides against a saved component, without changing owner defaults. */
export function compileStates(component: UamComponentModel, states: States, scope: UamComponentSelector): EditPlan {
	const context = behaviorContext(component, scope);
	appendStates(context, states);
	return finishBehaviors(context);
}
