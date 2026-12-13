import type { SectionVector } from './section-geometry';

type Triangle = readonly [number, number, number];
type Edge = readonly [number, number];
type Point = readonly [number, number];

const MIN_POSITION_TOLERANCE = 0.000001;
// Match duplicated boundary vertices at the precision of 16-bit XKT positions.
const QUANTIZATION_STEPS = 65_535;
const COLLINEAR_TOLERANCE = 0.0001;
const PICK_EDGE_TOLERANCE = 0.002;

/** Recover the outer ring of the horizontal triangle patch under the pick. */
export function findHorizontalFaceBoundary(
	geometry: { positions: readonly number[]; indices: readonly number[] },
	hit: ArrayLike<number>,
	normal: ArrayLike<number>,
	bounds: ArrayLike<number>
): SectionVector[] | undefined {
	const axis = dominantAxis(normal);
	const u = (axis + 1) % 3;
	const v = (axis + 2) % 3;
	const extent = Math.max(bounds[3] - bounds[0], bounds[4] - bounds[1], bounds[5] - bounds[2]);
	const tolerance = Math.max(extent / QUANTIZATION_STEPS, MIN_POSITION_TOLERANCE);
	const point: Point = [hit[u], hit[v]];
	const vertices: SectionVector[] = [];
	const triangles: Triangle[] = [];
	const vertexIds = new Map<string, number>();
	let closest: number = Infinity;
	let seed: Triangle | undefined;

	for (let i = 0; i + 2 < geometry.indices.length; i += 3) {
		const a = readPosition(geometry.positions, geometry.indices[i]);
		const b = readPosition(geometry.positions, geometry.indices[i + 1]);
		const c = readPosition(geometry.positions, geometry.indices[i + 2]);
		if (!a || !b || !c) continue;
		const elevation = (a[axis] + b[axis] + c[axis]) / 3;
		if (Math.max(a[axis], b[axis], c[axis]) - Math.min(a[axis], b[axis], c[axis]) > tolerance) {
			continue;
		}
		const pa: Point = [a[u], a[v]];
		const pb: Point = [b[u], b[v]];
		const pc: Point = [c[u], c[v]];
		const area = turn(pa, pb, pc);
		if (Math.abs(area) <= tolerance * tolerance) continue;

		const triangle: Triangle = [register(a), register(b), register(c)];
		if (triangle[0] === triangle[1] || triangle[1] === triangle[2] || triangle[0] === triangle[2]) {
			continue;
		}
		triangles.push(triangle);
		const distance = Math.abs(elevation - hit[axis]);
		if (distance < closest && contains(point, pa, pb, pc, area)) {
			closest = distance;
			seed = triangle;
		}
	}

	if (!seed || closest > Math.max(tolerance * 4, extent * PICK_EDGE_TOLERANCE)) return undefined;
	return outerCorners(traceBoundary(connectedBoundary(seed, triangles)), vertices, u, v);

	function register(vertex: SectionVector): number {
		const key = vertex
			.map((value, dimension) => Math.round((value - bounds[dimension]) / tolerance))
			.join(':');
		const existing = vertexIds.get(key);
		if (existing !== undefined) return existing;
		const id = vertices.length;
		vertices.push(vertex);
		vertexIds.set(key, id);
		return id;
	}
}

function outerCorners(
	loops: readonly number[][],
	vertices: readonly SectionVector[],
	u: number,
	v: number
): SectionVector[] | undefined {
	let outer: number[] = [];
	let largestArea = 0;
	for (const ring of loops) {
		const area = ringArea(ring, vertices, u, v);
		if (area <= largestArea) continue;
		outer = ring;
		largestArea = area;
	}
	const corners = outer.filter((id, i) => {
		const a = vertices[outer[(i + outer.length - 1) % outer.length]];
		const b = vertices[id];
		const c = vertices[outer[(i + 1) % outer.length]];
		const area = turn([a[u], a[v]], [b[u], b[v]], [c[u], c[v]]);
		const sideProduct = Math.hypot(b[u] - a[u], b[v] - a[v]) * Math.hypot(c[u] - b[u], c[v] - b[v]);
		return Math.abs(area) > sideProduct * COLLINEAR_TOLERANCE;
	});
	return corners.length >= 3 ? corners.map((id) => vertices[id]) : undefined;
}

function dominantAxis(normal: ArrayLike<number>): number {
	let axis = 0;
	for (let i = 1; i < 3; i += 1) {
		if (Math.abs(normal[i]) > Math.abs(normal[axis])) axis = i;
	}
	return axis;
}

function readPosition(positions: readonly number[], index: number): SectionVector | undefined {
	const start = index * 3;
	const point: SectionVector = [positions[start], positions[start + 1], positions[start + 2]];
	return point.every(Number.isFinite) ? point : undefined;
}

function turn(a: Point, b: Point, c: Point): number {
	return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

function contains(point: Point, a: Point, b: Point, c: Point, area: number): boolean {
	return [turn(a, b, point), turn(b, c, point), turn(c, a, point)].every(
		(side) => side / area >= -PICK_EDGE_TOLERANCE
	);
}

function triangleEdges([a, b, c]: Triangle): Edge[] {
	return [
		[a, b],
		[b, c],
		[c, a]
	];
}

function edgeKey([a, b]: Edge): string {
	return a < b ? `${a}:${b}` : `${b}:${a}`;
}

/** Shared triangle edges are internal. Traverse only the patch connected to the hit triangle. */
function connectedBoundary(seed: Triangle, triangles: readonly Triangle[]): Edge[] {
	const edgeOwners = new Map<string, Triangle[]>();
	for (const triangle of triangles) {
		for (const edge of triangleEdges(triangle)) {
			const key = edgeKey(edge);
			const owners = edgeOwners.get(key);
			if (owners) owners.push(triangle);
			else edgeOwners.set(key, [triangle]);
		}
	}
	const queue = [seed];
	const visited = new Set(queue);
	const boundary: Edge[] = [];
	for (let i = 0; i < queue.length; i += 1) {
		for (const edge of triangleEdges(queue[i])) {
			const owners = edgeOwners.get(edgeKey(edge)) ?? [];
			if (owners.length === 1) boundary.push(edge);
			for (const owner of owners) {
				if (visited.has(owner)) continue;
				visited.add(owner);
				queue.push(owner);
			}
		}
	}
	return boundary;
}

function traceBoundary(edges: readonly Edge[]): number[][] {
	const adjacent = new Map<number, number[]>();
	for (const [a, b] of edges) {
		adjacent.set(a, [...(adjacent.get(a) ?? []), b]);
		adjacent.set(b, [...(adjacent.get(b) ?? []), a]);
	}
	const visited = new Set<number>();
	const loops: number[][] = [];
	for (const start of adjacent.keys()) {
		if (visited.has(start)) continue;
		const ring: number[] = [];
		let current: number | undefined = start;
		while (current !== undefined && !visited.has(current)) {
			visited.add(current);
			const neighbors: number[] | undefined = adjacent.get(current);
			if (neighbors?.length !== 2) break;
			const previous = ring.at(-1);
			ring.push(current);
			current = neighbors[0] === previous ? neighbors[1] : neighbors[0];
		}
		if (current === start && ring.length >= 3) loops.push(ring);
	}
	return loops;
}

function ringArea(
	ring: readonly number[],
	vertices: readonly SectionVector[],
	u: number,
	v: number
): number {
	if (!ring.length) return 0;
	const origin = vertices[ring[0]];
	let area = 0;
	for (let i = 1; i + 1 < ring.length; i += 1) {
		const a = vertices[ring[i]];
		const b = vertices[ring[i + 1]];
		area += turn([origin[u], origin[v]], [a[u], a[v]], [b[u], b[v]]);
	}
	return Math.abs(area);
}
