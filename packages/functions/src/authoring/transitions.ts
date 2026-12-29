import { EaseType, TransitionActionType } from '@openfairygui/core';
import type { UamComponentModel, UamComponentSelector, UamTransitionModel } from '@openfairygui/core/uam';
import { behaviorContext, blocker, finishBehaviors, type BehaviorContext } from './resolve.js';
import { name, projectDecimal, record, stableBehaviorName, tuple, type EditPlan, type Transitions } from './types.js';

type Track = 'alpha' | 'offsetY';

function validEndpoints(track: Track, values: unknown) {
	return (
		tuple(values, 2) &&
		values.every((value) => projectDecimal(value) && (track !== 'alpha' || (value >= 0 && value <= 1)))
	);
}

function endpoint(parts: unknown[], value: number, index: number) {
	const previous = parts[index];
	if (
		(typeof previous === 'number' || (typeof previous === 'string' && previous.trim())) &&
		Number(previous) === value
	)
		return parts;
	const result = [...parts];
	result[index] = String(value);
	return result;
}

/** An intro track starts at frame zero. Later non-overlapping keyframes are not replacement candidates. */
function mergeTrack(
	parent: string,
	transition: UamTransitionModel,
	targetNodeId: string,
	track: Track,
	values: [number, number],
	duration: number,
	easeType: EaseType,
) {
	const actionType = track === 'alpha' ? TransitionActionType.Alpha : TransitionActionType.XY;
	const target = `${transition.name}.${track}`;
	const items = transition.items.filter((i) => i.actionType === actionType && i.targetNodeId === targetNodeId);
	const starts = items.filter((i) => i.time === 0);
	if (starts.length > 1)
		return blocker(
			'ambiguous',
			target,
			'Resolve duplicate tracks at frame zero.',
			transition.items.flatMap((item, index) =>
				item.actionType === actionType && item.targetNodeId === targetNodeId && item.time === 0
					? [
							`${parent}/${transition.name}/items[${index}] ${targetNodeId ? '#' + targetNodeId : 'self'} ${track} (${item.duration} frames, ease ${item.easeType})`,
						]
					: [],
			),
		);
	const old = starts[0];
	const repeat = old?.repeat ?? 0;
	if (items.some((item) => item.time !== 0 && (repeat < 0 || item.time < duration * (1 + repeat))))
		return blocker('track_conflict', target, 'Keep later keyframes outside the requested tween.');
	const index = track === 'alpha' ? 0 : 1;
	if (!old) {
		const parts = (value: number) => (index === 0 ? [String(value)] : ['-', String(value)]);
		transition.items.push({
			name: '',
			time: 0,
			targetNodeId,
			actionType,
			tween: true,
			duration,
			easeType,
			startValue: parts(values[0]),
			endValue: parts(values[1]),
			repeat: 0,
			yoyo: false,
			label: '',
			endLabel: '',
			path: '',
			customEasePath: '',
		});
		return;
	}
	const retime = duration !== old.duration || easeType !== old.easeType;
	if (
		!old.tween ||
		old.path ||
		old.customEasePath ||
		[old.startValue, old.endValue].some(
			(parts) => parts.length !== index + 1 || (index === 1 && retime && parts[0] !== '-'),
		)
	)
		return blocker(
			'track_conflict',
			target,
			'Choose a simple tween without paths, percentages or conflicting X timing.',
		);
	const startValue = endpoint(old.startValue, values[0], index);
	const endValue = endpoint(old.endValue, values[1], index);
	if (retime || startValue !== old.startValue || endValue !== old.endValue) {
		transition.items[transition.items.indexOf(old)] = { ...old, duration, easeType, startValue, endValue };
	}
}

export function appendTransitions({ owner, plan, target }: BehaviorContext, transitions: Transitions) {
	const invalid = (key: string, next: string) => plan.blockers.push(blocker('invalid_property', key, next));
	if (!record(transitions)) {
		invalid('transitions', 'Supply a map of named transitions.');
		return;
	}
	for (const [transitionName, input] of Object.entries(transitions)) {
		if (!stableBehaviorName(transitionName, owner?.component.transitions)) {
			invalid(transitionName, 'Choose a distinct transition name without CR or outer whitespace.');
			continue;
		}
		if (
			!record(input, ['target', 'duration', 'ease', 'alpha', 'offsetY']) ||
			!name(input.target) ||
			!name(input.duration) ||
			!name(input.ease) ||
			(!('alpha' in input) && !('offsetY' in input))
		) {
			invalid(transitionName, 'Supply a target, duration, ease and alpha or offsetY.');
			continue;
		}
		const node = input.target === 'self' ? undefined : target(input.target);
		if (node?.kind === 'group' && node.advanced !== true) {
			invalid(input.target, 'Choose a runtime child; only advanced groups can be transition targets.');
			continue;
		}
		const targetNodeId = input.target === 'self' ? '' : node?.id;
		const ease = EaseType[input.ease as keyof typeof EaseType];
		if (typeof ease !== 'number' || ease === EaseType.Custom) {
			invalid(transitionName, 'Use a built-in easing name such as QuadOut.');
			continue;
		}
		const parent = `${owner?.scope.packageId}/${owner?.scope.componentResourceId}`;
		const timelines = owner?.component.transitions ?? [];
		const matches = timelines.filter((t) => t.name === transitionName);
		if (matches.length > 1) {
			plan.blockers.push(
				blocker(
					'ambiguous',
					transitionName,
					'Use a unique transition name.',
					timelines.flatMap((t, index) =>
						t.name === transitionName
							? [`${parent}/transitions[${index}] ${t.name} (${t.fps} fps, ${t.items.length} items)`]
							: [],
					),
				),
			);
			continue;
		}
		const old = matches[0];
		const fps = old?.fps ?? 30;
		const seconds = /^\d+(?:\.\d+)?s$/.test(input.duration) ? Number(input.duration.slice(0, -1)) : NaN;
		const frames = seconds * fps;
		const duration = Math.round(frames);
		if (!Number.isSafeInteger(fps) || fps <= 0 || !Number.isSafeInteger(duration) || duration < 1) {
			invalid(
				transitionName,
				'Use positive decimal seconds (e.g. 0.4s) and a valid fps yielding at least one frame.',
			);
			continue;
		}
		if (Math.abs(duration - frames) > Number.EPSILON * frames)
			plan.warnings.push(
				`${transitionName}: ${input.duration} at ${fps} fps rounded to ${duration} frames (${duration / fps}s).`,
			);
		const transition: UamTransitionModel = old
			? { ...old, items: [...old.items] }
			: { name: transitionName, fps, autoPlay: false, autoPlayTimes: 1, autoPlayDelay: 0, options: 0, items: [] };
		for (const track of ['alpha', 'offsetY'] as const) {
			if (!(track in input)) continue;
			if (!validEndpoints(track, input[track])) {
				invalid(
					`${transitionName}.${track}`,
					'Use two finite values with at most two decimal places; alpha must be in [0,1].',
				);
				continue;
			}
			// Native XY is relative to the owner only. A child track would overwrite its position.
			if (track === 'offsetY' && input.target !== 'self') {
				invalid(`${transitionName}.${track}`, 'Relative Y requires target self.');
				continue;
			}
			if (targetNodeId === undefined) continue;
			const issue = mergeTrack(parent, transition, targetNodeId, track, input[track]!, duration, ease);
			if (issue) plan.blockers.push(issue);
		}
		if (owner && (!old || transition.items.some((item, index) => old.items[index] !== item)))
			plan.operations.push({
				kind: old ? 'updateTransition' : 'addTransition',
				selector: { ...owner.scope, transitionName },
				transition,
			});
	}
}

/** Compile native frame-zero tweens. New timelines use 30 fps; existing timelines keep their own rate. */
export function compileTransitions(
	component: UamComponentModel,
	transitions: Transitions,
	scope: UamComponentSelector,
): EditPlan {
	const context = behaviorContext(component, scope);
	appendTransitions(context, transitions);
	return finishBehaviors(context);
}
