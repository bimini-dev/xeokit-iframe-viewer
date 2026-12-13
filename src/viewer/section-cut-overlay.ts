import { math, type Viewer } from '@xeokit/xeokit-sdk';
import type { SectionCut, SectionPlaneState } from './section-cut';
import {
	getSectionOffsetRange,
	offsetSectionPosition,
	type SectionDirection,
	type SectionFrame,
	type SectionOffsetRange,
	type SectionVector
} from './section-geometry';

type SideDirection = Exclude<SectionDirection, 'x'>;
type Point = readonly [number, number];

export interface SectionCutOverlayOptions {
	canvas: HTMLCanvasElement;
	viewer: Pick<Viewer, 'camera' | 'cameraControl'>;
	cut: Pick<SectionCut, 'frame' | 'paused' | 'getPlane'>;
	/** The same world-space AABB used to derive the slider limits and the initial side offsets. */
	getBounds: () => ArrayLike<number> | null;
	/** Apply the signed world offset through the same viewer path used by the slider. */
	onMove: (direction: SectionDirection, offset: number) => void;
}

interface Projection {
	readonly view: number[];
	readonly matrix: number[];
	readonly halfWidth: number;
	readonly halfHeight: number;
}

interface HandleProjection {
	readonly screenAxis: Point;
	readonly pixelsPerUnit: number;
}

interface Drag {
	readonly direction: SectionDirection;
	readonly pointerId: number;
	readonly start: Point;
	readonly startOffset: number;
	readonly projection: HandleProjection;
	readonly limits: SectionOffsetRange;
	readonly cameraPointerEnabled: boolean;
	moved: boolean;
	pendingOffset: number | null;
	lastOffset: number;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const DIRECTIONS: readonly SectionDirection[] = ['x', 'y+', 'y-', 'z+', 'z-'];
const MIN_CLIP_W = 0.000001;
const DRAG_THRESHOLD_PX = 2;
const HANDLE_INITIAL_RADIUS_PX = 52;
const HANDLE_HIT_WIDTH_PX = 24;
// Above scene annotations and below the viewer's About controls.
const OVERLAY_Z_INDEX = 95_000;
const PRIMARY_BUTTON = 0;
const PRIMARY_BUTTON_MASK = 1;

/** Projects the world-space section outline and drag handle over the xeokit canvas. */
export class SectionCutOverlay {
	private readonly root: SVGSVGElement;
	private readonly outlines: ReadonlyMap<SectionDirection, SVGPolygonElement>;
	private readonly handle: SVGGElement;
	private readonly forwardArrow: SVGPolygonElement;
	private readonly backwardArrow: SVGPolygonElement;
	private readonly hitArea: SVGLineElement;
	private handleFrame: SectionFrame | null = null;
	private handleRadius: number | null = null;
	private readonly observer: ResizeObserver;
	private readonly cameraSubscriptions: string[];
	private readonly events: AbortController = new AbortController();
	private activeDirection: SectionDirection | null = null;
	private previewDirection: SideDirection | null = null;
	private handleProjection: HandleProjection | null = null;
	private drag: Drag | null = null;
	private animationFrame: number | null = null;
	private ownsMouseSequence: boolean = false;

	constructor(private readonly options: SectionCutOverlayOptions) {
		const doc: Document = options.canvas.ownerDocument;
		this.root = doc.createElementNS(SVG_NS, 'svg');
		const outlineGroup: SVGGElement = doc.createElementNS(SVG_NS, 'g');
		this.outlines = new Map(
			DIRECTIONS.map((direction): [SectionDirection, SVGPolygonElement] => {
				const outline: SVGPolygonElement = doc.createElementNS(SVG_NS, 'polygon');
				outline.classList.add('section-cut-outline');
				outlineGroup.append(outline);
				return [direction, outline];
			})
		);
		this.handle = doc.createElementNS(SVG_NS, 'g');
		this.forwardArrow = doc.createElementNS(SVG_NS, 'polygon');
		this.backwardArrow = doc.createElementNS(SVG_NS, 'polygon');
		this.hitArea = doc.createElementNS(SVG_NS, 'line');
		this.root.setAttribute('aria-hidden', 'true');
		this.root.style.position = 'fixed';
		this.root.style.zIndex = String(OVERLAY_Z_INDEX);
		this.root.style.pointerEvents = 'none';
		this.root.style.touchAction = 'none';
		this.root.style.overflow = 'hidden';
		this.root.style.display = 'none';
		setAttributes(this.hitArea, {
			stroke: 'transparent',
			'stroke-width': String(HANDLE_HIT_WIDTH_PX),
			'stroke-linecap': 'round'
		});
		this.handle.append(this.hitArea, this.backwardArrow, this.forwardArrow);
		this.root.append(outlineGroup, this.handle);
		options.canvas.after(this.root);

		this.cameraSubscriptions = [
			options.viewer.camera.on('viewMatrix', this.refresh),
			options.viewer.camera.on('projMatrix', this.refresh)
		];
		this.observer = new ResizeObserver(this.refresh);
		this.observer.observe(options.canvas);
		this.listenForDrag();
	}

	/** Pass null when the viewer closes the section panel or suspends its canvas interaction. */
	setActiveDirection(direction: SectionDirection | null): void {
		if (this.activeDirection === direction) return;
		this.stopDrag();
		this.handleProjection = null;
		this.activeDirection = direction;
		if (direction === null) this.previewDirection = null;
		this.refresh();
	}

	/** Preview an unadded direction at its starting offset without creating a section plane. */
	setPreviewDirection(direction: SideDirection | null): void {
		if (this.previewDirection === direction) return;
		this.handleProjection = null;
		this.previewDirection = direction;
		this.refresh();
	}

	/** Reproject after the cut or scene bounds change. Camera changes are observed internally. */
	refresh = (): void => {
		if (this.animationFrame !== null || this.events.signal.aborted) return;
		if (this.activeDirection === null && this.root.style.display === 'none') return;
		this.animationFrame = requestAnimationFrame((): void => {
			this.animationFrame = null;
			if (this.drag && this.canContinueDrag(this.drag)) this.flushDrag(this.drag);
			this.draw();
		});
	};

	destroy(): void {
		this.stopDrag();
		this.events.abort();
		this.observer.disconnect();
		for (const subscription of this.cameraSubscriptions)
			this.options.viewer.camera.off(subscription);
		if (this.animationFrame !== null) cancelAnimationFrame(this.animationFrame);
		this.animationFrame = null;
		this.root.remove();
	}

	private draw(): void {
		const { cut, canvas, viewer, getBounds } = this.options;
		const direction: SectionDirection | null = this.activeDirection;
		const frame: SectionFrame | null = cut.frame;
		const bounds: ArrayLike<number> | null = direction && frame && !cut.paused ? getBounds() : null;
		const active: SectionPlaneState | undefined = direction ? cut.getPlane(direction) : undefined;
		const rect: DOMRect | null = bounds && active ? canvas.getBoundingClientRect() : null;
		if (!direction || !frame || !bounds || !rect || !(rect.width > 0 && rect.height > 0)) {
			this.stopDrag();
			this.root.style.display = 'none';
			this.handleProjection = null;
			return;
		}
		this.root.style.display = '';
		this.root.style.left = `${rect.left}px`;
		this.root.style.top = `${rect.top}px`;
		this.root.style.width = `${rect.width}px`;
		this.root.style.height = `${rect.height}px`;
		const projection: Projection = {
			view: viewer.camera.viewMatrix,
			matrix: viewer.camera.projMatrix,
			halfWidth: rect.width / 2,
			halfHeight: rect.height / 2
		};
		this.drawPlanes(frame, bounds, projection, direction);
	}

	private drawPlanes(
		frame: SectionFrame,
		bounds: ArrayLike<number>,
		projection: Projection,
		activeDirection: SectionDirection
	): void {
		const candidate: SideDirection | null = this.previewDirection;
		const preview: SideDirection | null =
			!this.drag && candidate && frame.axes[candidate] && !this.options.cut.getPlane(candidate)
				? candidate
				: null;
		this.handleProjection = null;
		this.handle.style.display = 'none';
		if (this.handleFrame !== frame) {
			this.handleFrame = frame;
			this.handleRadius = null;
		}
		for (const [direction, outline] of this.outlines) {
			const isPreview: boolean = direction === preview;
			const highlighted: boolean = isPreview || (!preview && direction === activeDirection);
			const points: readonly Point[] | null = this.projectPlane(
				frame,
				bounds,
				projection,
				direction,
				isPreview,
				highlighted
			);
			if (points && points.length >= 3) {
				outline.setAttribute('points', svgPoints(points));
				outline.toggleAttribute('data-highlighted', highlighted);
				outline.toggleAttribute('data-preview', isPreview);
			} else {
				outline.removeAttribute('points');
			}
		}
	}

	private projectPlane(
		frame: SectionFrame,
		bounds: ArrayLike<number>,
		projection: Projection,
		direction: SectionDirection,
		isPreview: boolean,
		highlighted: boolean
	): readonly Point[] | null {
		const axis: SectionVector | undefined = frame.axes[direction];
		if (!axis) return null;
		const plane: SectionPlaneState | undefined = this.options.cut.getPlane(direction);
		if (!plane && !isPreview) return null;
		const offset: number | undefined =
			plane?.offset ?? getSectionOffsetRange(bounds, frame.position, axis)?.max;
		if (offset === undefined) return null;
		const position: SectionVector =
			plane?.position ?? offsetSectionPosition(frame.position, axis, offset);
		const layout = layoutPlane(frame, direction, axis, position, bounds, projection);
		if (!layout) return null;
		if (highlighted) {
			const anchor: SectionVector = direction === 'x' ? position : layout.center;
			this.showHandle(
				frame,
				direction,
				anchor,
				axis,
				projection,
				plane?.reversed === true,
				!isPreview
			);
		}
		return layout.outline;
	}

	private showHandle(
		frame: SectionFrame,
		direction: SectionDirection,
		anchor: SectionVector,
		axis: SectionVector,
		projection: Projection,
		reversed: boolean,
		interactive: boolean
	): void {
		const center: number[] = toClip(anchor, 1, projection);
		const depth: number = center[3];
		if (!(depth > MIN_CLIP_W) || Math.abs(center[2]) > depth) return;
		// Choose a legible size when the cut is created, then keep that size in world units.
		const unitsToPixels: number = Math.abs((projection.matrix[0] * projection.halfWidth) / depth);
		if (!(unitsToPixels > 0) || !Number.isFinite(unitsToPixels)) return;
		const radius: number = (this.handleRadius ??= HANDLE_INITIAL_RADIUS_PX / unitsToPixels);
		const tangent: SectionVector = direction === 'x' ? frame.outlineUp : frame.axes.x;
		const point = (along: number, across: number): number[] =>
			toClip(
				offsetSectionPosition(
					offsetSectionPosition(anchor, axis, along * radius),
					tangent,
					across * radius
				),
				1,
				projection
			);
		const front: number[] = point(1, 0);
		const back: number[] = point(-1, 0);
		if (front[3] <= MIN_CLIP_W || back[3] <= MIN_CLIP_W) return;

		const [x1, y1]: Point = toPixels(back, projection);
		const [x2, y2]: Point = toPixels(front, projection);
		const span: number = Math.hypot(x2 - x1, y2 - y1);
		// At an axial view the projected drag direction has no usable length. The slider still works.
		if (!Number.isFinite(span) || span <= DRAG_THRESHOLD_PX) return;
		this.drawArrow(
			this.forwardArrow,
			[front, point(0.17, -0.22), point(0.17, 0.22)],
			projection,
			!reversed
		);
		this.drawArrow(
			this.backwardArrow,
			[back, point(-0.17, 0.22), point(-0.17, -0.22)],
			projection,
			reversed
		);
		setAttributes(this.hitArea, { x1: String(x1), y1: String(y1), x2: String(x2), y2: String(y2) });
		this.hitArea.style.pointerEvents = interactive ? 'stroke' : 'none';
		this.hitArea.style.cursor = this.drag ? 'grabbing' : 'grab';
		this.handle.style.opacity = interactive ? '1' : '0.7';
		this.handle.style.display = '';
		this.handleProjection = interactive
			? { screenAxis: [(x2 - x1) / span, (y2 - y1) / span], pixelsPerUnit: span / (2 * radius) }
			: null;
	}

	private drawArrow(
		arrow: SVGPolygonElement,
		points: readonly number[][],
		projection: Projection,
		cutSide: boolean
	): void {
		const projected: Point[] = clipNearPlane(points)
			.filter((point: number[]): boolean => point[3] > MIN_CLIP_W)
			.map((point: number[]): Point => toPixels(point, projection));
		setAttributes(arrow, {
			points: svgPoints(projected),
			fill: cutSide ? 'var(--primary)' : 'var(--bg)',
			stroke: cutSide ? 'var(--bg)' : 'var(--primary)'
		});
	}

	private listenForDrag(): void {
		const signal: AbortSignal = this.events.signal;
		this.handle.addEventListener('pointerdown', this.beginDrag, { signal });
		this.handle.addEventListener('pointermove', this.updateDrag, { signal });
		this.handle.addEventListener('pointerup', this.endDrag, { signal });
		this.handle.addEventListener('pointercancel', this.cancelPointerDrag, { signal });
		this.handle.addEventListener('lostpointercapture', this.cancelPointerDrag, { signal });
		this.handle.addEventListener(
			'contextmenu',
			(event: MouseEvent): void => event.preventDefault(),
			{ signal }
		);
		this.handle.addEventListener('wheel', this.forwardWheel, { signal, passive: false });
		window.addEventListener('blur', this.stopDrag, { signal });
		window.addEventListener('resize', this.refresh, { signal });
		window.addEventListener('pointerdown', this.releaseMouseSequence, { signal, capture: true });
		// xeokit listens for mouseup in document capture and can reuse the previous scene mousedown.
		// Claim only compatibility events from a handle drag before that listener sees them.
		window.addEventListener('mouseup', this.blockSceneMouse, { signal, capture: true });
		window.addEventListener('click', this.blockSceneMouse, { signal, capture: true });
		window.addEventListener('dblclick', this.blockSceneMouse, { signal, capture: true });
	}

	private beginDrag = (event: PointerEvent): void => {
		const { cut, getBounds, viewer } = this.options;
		const direction: SectionDirection | null = this.activeDirection;
		const projection: HandleProjection | null = this.handleProjection;
		if (!event.isPrimary || event.button !== PRIMARY_BUTTON || this.drag) return;
		// Even a resting handle must never send a primary click to xeokit's document listener.
		event.preventDefault();
		event.stopPropagation();
		this.ownsMouseSequence = true;
		if (!direction || !projection || cut.paused) return;
		const frame: SectionFrame | null = cut.frame;
		const axis: SectionVector | undefined = frame?.axes[direction];
		const plane: SectionPlaneState | undefined = cut.getPlane(direction);
		const bounds: ArrayLike<number> | null = getBounds();
		const limits: SectionOffsetRange | null =
			frame && axis && bounds ? getSectionOffsetRange(bounds, frame.position, axis) : null;
		if (!plane || !limits || limits.min >= limits.max) return;
		this.handle.setPointerCapture(event.pointerId);
		this.drag = {
			direction,
			pointerId: event.pointerId,
			start: [event.clientX, event.clientY],
			startOffset: plane.offset,
			projection,
			limits,
			cameraPointerEnabled: viewer.cameraControl.pointerEnabled,
			moved: false,
			pendingOffset: null,
			lastOffset: plane.offset
		};
		viewer.cameraControl.pointerEnabled = false;
		this.refresh();
	};

	private updateDrag = (event: PointerEvent): void => {
		const drag: Drag | null = this.drag;
		if (!drag || drag.pointerId !== event.pointerId) return;
		if (!(event.buttons & PRIMARY_BUTTON_MASK) || !this.canContinueDrag(drag)) {
			this.stopDrag();
			return;
		}
		event.stopPropagation();
		this.queueOffset(drag, event);
		this.refresh();
	};

	private endDrag = (event: PointerEvent): void => {
		const drag: Drag | null = this.drag;
		if (!drag || drag.pointerId !== event.pointerId) return;
		event.stopPropagation();
		try {
			if (this.canContinueDrag(drag)) {
				this.queueOffset(drag, event);
				this.flushDrag(drag);
			}
		} finally {
			this.stopDrag();
		}
	};

	private cancelPointerDrag = (event: PointerEvent): void => {
		if (this.drag?.pointerId === event.pointerId) this.stopDrag();
	};

	private canContinueDrag(drag: Drag): boolean {
		return (
			!this.options.cut.paused &&
			this.activeDirection === drag.direction &&
			!!this.options.cut.getPlane(drag.direction)
		);
	}

	private queueOffset(drag: Drag, event: PointerEvent): void {
		const [dx, dy]: Point = drag.projection.screenAxis;
		const pixels: number =
			(event.clientX - drag.start[0]) * dx + (event.clientY - drag.start[1]) * dy;
		if (!drag.moved && Math.abs(pixels) <= DRAG_THRESHOLD_PX) return;
		drag.moved = true;
		const offset: number = drag.startOffset + pixels / drag.projection.pixelsPerUnit;
		drag.pendingOffset = Math.min(drag.limits.max, Math.max(drag.limits.min, offset));
	}

	private flushDrag(drag: Drag): void {
		const offset: number | null = drag.pendingOffset;
		drag.pendingOffset = null;
		if (offset === null || offset === drag.lastOffset) return;
		drag.lastOffset = offset;
		this.options.onMove(drag.direction, offset);
	}

	private stopDrag = (): void => {
		const drag: Drag | null = this.drag;
		if (!drag) return;
		this.drag = null;
		if (this.handle.hasPointerCapture(drag.pointerId))
			this.handle.releasePointerCapture(drag.pointerId);
		this.options.viewer.cameraControl.pointerEnabled = drag.cameraPointerEnabled;
		this.refresh();
	};

	private releaseMouseSequence = (event: PointerEvent): void => {
		if (!this.drag && event.isPrimary && event.button === PRIMARY_BUTTON)
			this.ownsMouseSequence = false;
	};

	private blockSceneMouse = (event: MouseEvent): void => {
		if (!this.ownsMouseSequence || event.button !== PRIMARY_BUTTON) return;
		if (event.type !== 'mouseup' && event.detail === 0) return;
		event.preventDefault();
		event.stopImmediatePropagation();
	};

	private forwardWheel = (event: WheelEvent): void => {
		event.preventDefault();
		event.stopPropagation();
		if (!this.drag) this.options.canvas.dispatchEvent(new WheelEvent('wheel', event));
	};
}

function layoutPlane(
	frame: SectionFrame,
	direction: SectionDirection,
	axis: SectionVector,
	position: SectionVector,
	bounds: ArrayLike<number>,
	projection: Projection
): { center: SectionVector; outline: Point[] } | null {
	const reference: SectionVector = direction === 'x' ? frame.outlineUp : frame.axes.x;
	const u: SectionVector = unitCross(reference, axis);
	const v: SectionVector = unitCross(axis, u);
	const across: SectionOffsetRange | null = getSectionOffsetRange(bounds, position, u);
	const along: SectionOffsetRange | null = getSectionOffsetRange(bounds, position, v);
	if (!across || !along) return null;
	const at = (x: number, y: number): SectionVector =>
		offsetSectionPosition(offsetSectionPosition(position, u, x), v, y);
	const corners: SectionVector[] = [
		at(across.min, along.min),
		at(across.max, along.min),
		at(across.max, along.max),
		at(across.min, along.max)
	];
	return {
		center: at((across.min + across.max) / 2, (along.min + along.max) / 2),
		outline: clipNearPlane(
			corners.map((point: SectionVector): number[] => toClip(point, 1, projection))
		)
			.filter((point: number[]): boolean => point[3] > MIN_CLIP_W)
			.map((point: number[]): Point => toPixels(point, projection))
	};
}

function unitCross(left: SectionVector, right: SectionVector): SectionVector {
	const crossed: number[] = math.normalizeVec3(math.cross3Vec3([...left], [...right]));
	return [crossed[0], crossed[1], crossed[2]];
}

function toClip(point: SectionVector, w: number, projection: Projection): number[] {
	return math.mulMat4v4(projection.matrix, math.mulMat4v4(projection.view, [...point, w]));
}

function toPixels(point: number[], projection: Projection): Point {
	return [
		(1 + point[0] / point[3]) * projection.halfWidth,
		(1 - point[1] / point[3]) * projection.halfHeight
	];
}

/** Clip in homogeneous coordinates before projection so an outline can cross the camera near plane. */
function clipNearPlane(corners: readonly number[][]): number[][] {
	const clipped: number[][] = [];
	for (let index: number = 0; index < corners.length; index += 1) {
		const from: number[] = corners[index];
		const to: number[] = corners[(index + 1) % corners.length];
		const a: number = from[2] + from[3];
		const b: number = to[2] + to[3];
		if (a >= 0) clipped.push(from);
		if (a >= 0 === b >= 0) continue;
		const ratio: number = a / (a - b);
		clipped.push(
			from.map(
				(value: number, coordinate: number): number => value + ratio * (to[coordinate] - value)
			)
		);
	}
	return clipped;
}

function svgPoints(points: readonly Point[]): string {
	return points.map((point: Point): string => point.join(',')).join(' ');
}

function setAttributes(element: SVGElement, attributes: Readonly<Record<string, string>>): void {
	for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
}
