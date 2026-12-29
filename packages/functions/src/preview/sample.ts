import { array } from '../authoring/types.js';

/** Nearest logical frame per request, preserving order and including both endpoints. */
export function sampleFrames(durationFrames: number, fps: number, seconds: number[]): number[] {
	if (
		!Number.isSafeInteger(durationFrames) ||
		durationFrames < 0 ||
		!Number.isFinite(fps) ||
		fps <= 0 ||
		!array(seconds)
	)
		throw new RangeError('Invalid timeline');
	return seconds.map((time) => {
		if (!Number.isFinite(time) || time < 0 || time > durationFrames / fps)
			throw new RangeError('Time outside timeline');
		return Math.round(time * fps);
	});
}
