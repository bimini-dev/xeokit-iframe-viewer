import type { PickResult, Viewer } from '@xeokit/xeokit-sdk';
import type {
	SectionCutChangedMessage,
	SectionCutCommand,
	SectionCutDirection,
	SectionCutPlaneState,
	SectionCutSideDirection,
	SectionCutState
} from '../protocol';
import { SectionCut, type SectionPlaneState } from './section-cut';
import { SectionCutOverlay } from './section-cut-overlay';
import type { HoverHighlight } from './hover';
import {
	createSectionFrame,
	getSectionOffsetRange,
	isHorizontalFace,
	type SectionFace,
	type SectionFrame,
	type SectionOffsetRange,
	type SectionVector
} from './section-geometry';

const BASE_DIRECTION = 'x';
const SIDE_DIRECTIONS: readonly SectionCutSideDirection[] = ['y+', 'y-', 'z+', 'z-'];
const DIRECTIONS: readonly SectionCutDirection[] = [BASE_DIRECTION, ...SIDE_DIRECTIONS];
const PARALLEL_DIRECTIONS = [
	[BASE_DIRECTION, null],
	['y+', 'y-'],
	['z+', 'z-']
] as const;
const MAX_PERCENT = 100;

interface SectionToolOptions {
	viewer: Viewer;
	canvas: HTMLCanvasElement;
	hover: HoverHighlight;
	getVisibleBounds: () => number[] | null;
	pickSurface: (coords: number[]) => PickResult | null;
	getHorizontalBoundary: (
		id: string,
		face: SectionFace,
		signal: AbortSignal
	) => Promise<SectionFace['boundary']>;
	onChanged: (message: SectionCutChangedMessage) => void;
}

/** Owns the iframe's transient section interaction and reports the panel's view of it. */
export class SectionTool {
	private readonly cut: SectionCut;
	private readonly overlay: SectionCutOverlay;
	private available = false;
	private opened = false;
	private activeDirection: SectionCutDirection = BASE_DIRECTION;
	private visibleBounds: number[] | null = null;
	private offsetBounds: number[] | null = null;
	private pickInput: { cursor: string; keyboardOnlyIfMouseover: boolean } | null = null;
	private pendingFacePick: AbortController | null = null;

	constructor(private readonly options: SectionToolOptions) {
		this.cut = new SectionCut(options.viewer.scene);
		this.overlay = new SectionCutOverlay({
			canvas: options.canvas,
			viewer: options.viewer,
			cut: this.cut,
			getBounds: () => this.visibleBounds,
			onMove: (direction, offset) => this.move(direction, offset)
		});
		options.canvas.addEventListener('keydown', this.handleKey);
	}

	get pickingFace(): boolean {
		return this.opened && this.cut.frame === null;
	}

	setAvailable(available: boolean): void {
		if (this.available === available) return;
		this.available = available;
		if (!available) this.clear();
		this.publish();
	}

	command(command: SectionCutCommand): void {
		if (!command || !this.available) return;
		switch (command.action) {
			case 'open':
				if (!this.opened) this.beginFacePick();
				break;
			case 'reset':
				if (this.opened) this.beginFacePick();
				break;
			case 'close':
				this.close();
				break;
			case 'pauseForNote':
				this.pauseForNote();
				break;
			case 'setEnabled':
				this.setEnabled(command.enabled);
				break;
			case 'selectDirection':
				this.select(command.direction);
				break;
			case 'move': {
				const limits: SectionOffsetRange | null = this.range(command.direction);
				if (limits && Number.isFinite(command.positionPercent)) {
					const fraction: number = clampPercent(command.positionPercent) / MAX_PERCENT;
					this.move(command.direction, limits.max - (limits.max - limits.min) * fraction);
				}
				break;
			}
			case 'add': {
				const limits: SectionOffsetRange | null = this.range(command.direction);
				if (limits && this.cut.addPlane(command.direction, limits.max)) {
					this.select(command.direction);
				}
				break;
			}
			case 'remove':
				if (this.cut.removePlane(command.direction)) {
					if (this.activeDirection === command.direction) this.activeDirection = BASE_DIRECTION;
					this.changed();
				}
				break;
			case 'reverse':
				if (
					this.activeDirection === command.direction &&
					this.cut.reversePlane(command.direction)
				) {
					this.changed();
				}
				break;
			case 'preview':
				this.overlay.setPreviewDirection(command.direction);
				break;
		}
	}

	/** Pause without losing plane settings or carrying clipping into a note's camera snapshot. */
	pauseForNote(): void {
		if (this.pickingFace) this.close();
		else this.setEnabled(false);
	}

	close(): void {
		if (!this.opened) return;
		this.clear();
		this.publish();
	}

	/** Recompute slider/overlay bounds once when the displayed models or their visibility change. */
	presentationChanged(): void {
		this.options.hover.clearSectionPreview();
		if (!this.cut.frame) return;
		this.visibleBounds = this.options.getVisibleBounds();
		this.offsetBounds = this.visibleBounds ?? this.offsetBounds;
		this.changed();
	}

	/** Called by the established primary scene click path while face selection is armed. */
	pickFace(coords: number[]): void {
		if (!this.pickingFace) return;
		this.options.hover.clearSectionPreview();
		const candidate = this.pickFaceCandidate(coords);
		if (!candidate) return;
		this.pendingFacePick?.abort();
		this.pendingFacePick = null;
		if (!isHorizontalFace(candidate.face.normal, candidate.face.worldUp)) {
			this.startCut(candidate.frame);
			return;
		}
		const request = new AbortController();
		this.pendingFacePick = request;
		void this.completeHorizontalPick(candidate, request);
	}

	private async completeHorizontalPick(
		candidate: { id: string; face: SectionFace; frame: SectionFrame },
		request: AbortController
	): Promise<void> {
		const boundary = await this.options
			.getHorizontalBoundary(candidate.id, candidate.face, request.signal)
			.catch(() => undefined);
		if (request.signal.aborted) return;
		this.pendingFacePick = null;
		const frame = boundary ? createSectionFrame({ ...candidate.face, boundary }) : null;
		this.startCut(frame ?? candidate.frame);
	}

	private startCut(frame: SectionFrame): void {
		this.cut.start(frame);
		this.finishFacePick();
		this.presentationChanged();
	}

	private pickFaceCandidate(
		coords: number[]
	): { id: string; face: SectionFace; frame: SectionFrame } | null {
		const hit: PickResult | null = this.options.pickSurface(coords);
		if (!hit?.entity || !hit.worldPos || !hit.worldNormal) return null;
		const camera = this.options.viewer.camera;
		const target: number[] = camera.projection === 'ortho' ? camera.look : hit.worldPos;
		const viewDirection: SectionVector = [
			target[0] - camera.eye[0],
			target[1] - camera.eye[1],
			target[2] - camera.eye[2]
		];
		// Copy the SDK's reusable pick arrays before fetching the outline for a confirmed click.
		const face: SectionFace = {
			position: Array.from(hit.worldPos),
			normal: Array.from(hit.worldNormal),
			worldUp: Array.from(camera.worldUp),
			viewDirection,
			viewUp: Array.from(camera.up)
		};
		const frame = createSectionFrame(face);
		return frame ? { id: String(hit.entity.id), face, frame } : null;
	}

	private beginFacePick(): void {
		this.clear();
		this.opened = true;
		const { canvas, hover, viewer } = this.options;
		this.pickInput = {
			cursor: canvas.style.cursor,
			keyboardOnlyIfMouseover: viewer.cameraControl.keyboardEnabledOnlyIfMouseover
		};
		canvas.style.cursor = 'crosshair';
		viewer.cameraControl.keyboardEnabledOnlyIfMouseover = false;
		hover.setSectionPicker((coords) => {
			const hit = this.options.pickSurface(coords);
			return hit?.entity && hit.worldPos && hit.worldNormal ? String(hit.entity.id) : null;
		});
		canvas.focus({ preventScroll: true });
		this.publish();
	}

	private finishFacePick(): void {
		if (!this.pickInput) return;
		this.options.hover.setSectionPicker(null);
		this.options.canvas.style.cursor = this.pickInput.cursor;
		this.options.viewer.cameraControl.keyboardEnabledOnlyIfMouseover =
			this.pickInput.keyboardOnlyIfMouseover;
		this.pickInput = null;
	}

	private handleKey = (event: KeyboardEvent): void => {
		if (event.key === 'Escape' && this.opened && !event.defaultPrevented) {
			event.preventDefault();
			this.close();
		} else if (event.key === 'Enter' && this.pickingFace && !event.defaultPrevented) {
			event.preventDefault();
			const { canvas } = this.options;
			this.pickFace([canvas.clientWidth / 2, canvas.clientHeight / 2]);
		}
	};

	private setEnabled(enabled: boolean): void {
		if (!this.cut.frame || this.cut.paused === !enabled) return;
		this.cut.setPaused(!enabled);
		this.changed();
	}

	private select(direction: SectionCutDirection): void {
		if (this.cut.paused || !this.cut.getPlane(direction)) return;
		this.activeDirection = direction;
		this.changed();
	}

	private move(direction: SectionCutDirection, offset: number): void {
		if (this.cut.paused || !this.cut.getPlane(direction)) return;
		const moved: boolean = this.cut.movePlane(direction, offset);
		if (moved || this.activeDirection !== direction) this.select(direction);
	}

	private range(direction: SectionCutDirection): SectionOffsetRange | null {
		if (!DIRECTIONS.includes(direction)) return null;
		const frame = this.cut.frame;
		const axis: SectionVector | undefined = frame?.axes[direction];
		return frame && axis && this.offsetBounds
			? getSectionOffsetRange(this.offsetBounds, frame.position, axis)
			: null;
	}

	private clear(): void {
		this.pendingFacePick?.abort();
		this.pendingFacePick = null;
		this.finishFacePick();
		this.overlay.setActiveDirection(null);
		this.overlay.setPreviewDirection(null);
		this.cut.clear();
		this.opened = false;
		this.activeDirection = BASE_DIRECTION;
		this.visibleBounds = null;
		this.offsetBounds = null;
	}

	private changed(): void {
		this.overlay.setPreviewDirection(null);
		this.overlay.setActiveDirection(this.cut.paused ? null : this.activeDirection);
		this.overlay.refresh();
		this.publish();
	}

	private publish(): void {
		this.options.onChanged({
			type: 'sectionCutChanged',
			available: this.available,
			section: this.state()
		});
	}

	private state(): SectionCutState {
		if (!this.opened) return { kind: 'closed' };
		const frame = this.cut.frame;
		if (!frame) return { kind: 'pickingFace' };
		const planes: SectionCutPlaneState[] = [];
		for (const direction of DIRECTIONS) {
			const plane: SectionPlaneState | undefined = this.cut.getPlane(direction);
			if (!plane) continue;
			const limits: SectionOffsetRange | null = this.range(direction);
			planes.push({
				direction,
				positionPercent:
					limits && limits.max > limits.min
						? clampPercent((MAX_PERCENT * (limits.max - plane.offset)) / (limits.max - limits.min))
						: 0,
				moved: plane.moved,
				reversed: plane.reversed
			});
		}
		return {
			kind: 'configured',
			enabled: !this.cut.paused,
			activeDirection: this.activeDirection,
			planes,
			addableDirections: SIDE_DIRECTIONS.filter(
				(direction) => !!frame.axes[direction] && !this.cut.getPlane(direction)
			),
			...(this.hidesWholeModel() ? { hidesWholeModel: true } : {})
		};
	}

	/** A crossed pair of parallel cuts can prove the visible bounds have no surviving interval. */
	private hidesWholeModel(): boolean {
		if (this.cut.paused || !this.visibleBounds) return false;
		return PARALLEL_DIRECTIONS.some(([forward, backward]): boolean => {
			const limits: SectionOffsetRange | null = this.range(forward);
			if (!limits) return false;
			const a: SectionPlaneState | undefined = this.cut.getPlane(forward);
			const b: SectionPlaneState | undefined = backward ? this.cut.getPlane(backward) : undefined;
			const min: number = Math.max(
				limits.min,
				a?.moved && a.reversed ? a.offset : -Infinity,
				b?.moved && !b.reversed ? -b.offset : -Infinity
			);
			const max: number = Math.min(
				limits.max,
				a?.moved && !a.reversed ? a.offset : Infinity,
				b?.moved && b.reversed ? -b.offset : Infinity
			);
			return min > max;
		});
	}
}

function clampPercent(percent: number): number {
	return Math.max(0, Math.min(MAX_PERCENT, percent));
}
