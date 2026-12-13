export type SectionVector = readonly [number, number, number];
export type SectionDirection = 'x' | 'y+' | 'y-' | 'z+' | 'z-';

export interface SectionFace {
	position: ArrayLike<number>;
	normal: ArrayLike<number>;
	worldUp: ArrayLike<number>;
	/** World-space viewing direction toward the surface at the time of the pick. */
	viewDirection: ArrayLike<number>;
	viewUp: ArrayLike<number>;
	/** Ordered outer boundary of the picked face, when it can be recovered reliably. */
	boundary?: readonly ArrayLike<number>[];
}

export interface SectionFrame {
	readonly position: SectionVector;
	readonly outlineUp: SectionVector;
	/** Unit vectors pointing into the side each section will remove. */
	readonly axes: Readonly<Partial<Record<SectionDirection, SectionVector>> & { x: SectionVector }>;
}

export interface SectionOffsetRange {
	readonly min: number;
	readonly max: number;
}

// Allow for quantization of picked normals when deciding whether world-up lies along the face normal.
const HORIZONTAL_ALIGNMENT = 0.9999;
const DIRECTION_TOLERANCE = 0.000001;

export function isHorizontalFace(normal: ArrayLike<number>, worldUp: ArrayLike<number>): boolean {
	const n = unit(normal);
	const up = unit(worldUp);
	return n !== null && up !== null && Math.abs(dot(n, up)) >= HORIZONTAL_ALIGNMENT;
}

/** Freeze the face-relative axes at the pick. A horizontal face without a usable outline has only X. */
export function createSectionFrame(face: SectionFace): SectionFrame | null {
	const position: SectionVector | null = readVector(face.position);
	const normal: SectionVector | null = unit(face.normal);
	const worldUp: SectionVector | null = unit(face.worldUp);
	const viewDirection: SectionVector | null = unit(face.viewDirection);
	const viewUp: SectionVector | null = unit(face.viewUp);
	if (!position || !normal || !worldUp || !viewDirection || !viewUp) return null;

	// Face the eye even if the picked normal came from the back of a two-sided surface.
	const x: SectionVector = dot(normal, viewDirection) > 0 ? scale(normal, -1) : normal;
	const z: SectionVector | null =
		Math.abs(dot(x, worldUp)) >= HORIZONTAL_ALIGNMENT
			? horizontalUp(face.boundary, x, viewDirection, viewUp)
			: unit(projectOntoPlane(worldUp, x));
	const y: SectionVector | null = z && unit(cross(z, x));
	// Even when side cuts are unavailable, freeze the initial outline orientation at the picked face.
	const outlineUp: SectionVector | null =
		z ?? unit(projectOntoPlane(viewUp, x)) ?? unit(cross(viewDirection, x));
	if (!outlineUp) return null;
	if (!z || !y) return { position, outlineUp, axes: { x } };

	return {
		position,
		outlineUp,
		axes: { x, 'y+': y, 'y-': scale(y, -1), 'z+': z, 'z-': scale(z, -1) }
	};
}

/** Offset a point in world units along a unit section axis. */
export function offsetSectionPosition(
	position: SectionVector,
	axis: SectionVector,
	offset: number
): SectionVector {
	return [
		position[0] + axis[0] * offset,
		position[1] + axis[1] * offset,
		position[2] + axis[2] * offset
	];
}

/** Project an AABB onto a unit axis, relative to the origin used for section offsets. */
export function getSectionOffsetRange(
	bounds: ArrayLike<number>,
	origin: SectionVector,
	axis: SectionVector
): SectionOffsetRange | null {
	let min: number = 0;
	let max: number = 0;
	for (let index: number = 0; index < axis.length; index += 1) {
		const low: number = bounds[index];
		const high: number = bounds[index + axis.length];
		if (!(low <= high)) return null;
		const first: number = (low - origin[index]) * axis[index];
		const last: number = (high - origin[index]) * axis[index];
		min += Math.min(first, last);
		max += Math.max(first, last);
	}
	return Number.isFinite(min) && Number.isFinite(max) ? { min, max } : null;
}

function horizontalUp(
	boundary: SectionFace['boundary'],
	normal: SectionVector,
	viewDirection: SectionVector,
	viewUp: SectionVector
): SectionVector | null {
	if (!boundary || boundary.length < 3) return null;

	const points: (SectionVector | null)[] = boundary.map(readVector);
	let longest: SectionVector | null = null;
	let longestLength: number = 0;
	let firstDirection: SectionVector | null = null;
	let hasNonparallelEdge: boolean = false;
	for (let index: number = 0; index < points.length; index += 1) {
		const start: SectionVector | null = points[index];
		const end: SectionVector | null = points[(index + 1) % points.length];
		if (!start || !end) return null;
		const edge: SectionVector = projectOntoPlane(
			[end[0] - start[0], end[1] - start[1], end[2] - start[2]],
			normal
		);
		const length: number = Math.hypot(...edge);
		if (!Number.isFinite(length)) return null;
		if (length === 0) continue;

		const direction: SectionVector = [edge[0] / length, edge[1] / length, edge[2] / length];
		firstDirection ??= direction;
		hasNonparallelEdge ||= Math.abs(dot(firstDirection, direction)) < 1 - DIRECTION_TOLERANCE;
		if (length > longestLength) {
			longest = direction;
			longestLength = length;
		}
	}
	if (!longest || !hasNonparallelEdge) return null;

	// Point the longest edge away from the viewer. For a top-down pick, use screen up, then right.
	const away: number = dot(longest, viewDirection);
	const up: number = dot(longest, viewUp);
	const right: number = dot(longest, cross(viewDirection, viewUp));
	const orientation: number =
		[away, up, right].find((value: number): boolean => Math.abs(value) > DIRECTION_TOLERANCE) ?? 0;
	return orientation < 0 ? scale(longest, -1) : longest;
}

function readVector(value: ArrayLike<number>): SectionVector | null {
	const vector: SectionVector = [value[0], value[1], value[2]];
	return vector.every(Number.isFinite) ? vector : null;
}

function unit(value: ArrayLike<number>): SectionVector | null {
	const vector: SectionVector | null = readVector(value);
	if (!vector) return null;
	const length: number = Math.hypot(...vector);
	if (!Number.isFinite(length) || length === 0) return null;
	return [vector[0] / length, vector[1] / length, vector[2] / length];
}

function projectOntoPlane(vector: SectionVector, normal: SectionVector): SectionVector {
	return offsetSectionPosition(vector, normal, -dot(vector, normal));
}

function scale(vector: SectionVector, factor: number): SectionVector {
	return [vector[0] * factor, vector[1] * factor, vector[2] * factor];
}

function dot(left: SectionVector, right: SectionVector): number {
	return left[0] * right[0] + left[1] * right[1] + left[2] * right[2];
}

function cross(left: SectionVector, right: SectionVector): SectionVector {
	return [
		left[1] * right[2] - left[2] * right[1],
		left[2] * right[0] - left[0] * right[2],
		left[0] * right[1] - left[1] * right[0]
	];
}
