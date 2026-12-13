import { SectionPlane, type Scene } from '@xeokit/xeokit-sdk';
import {
	offsetSectionPosition,
	type SectionDirection,
	type SectionFrame,
	type SectionVector
} from './section-geometry';

type AdditionalDirection = Exclude<SectionDirection, 'x'>;

export interface SectionPlaneState {
	readonly position: SectionVector;
	/** Signed distance from the picked point along the original axis, in world units. */
	readonly offset: number;
	readonly reversed: boolean;
	readonly moved: boolean;
}

interface OwnedPlane {
	readonly plane: SectionPlane;
	readonly axis: SectionVector;
	offset: number;
	reversed: boolean;
	moved: boolean;
}

/** Owns scene-wide clipping for one face selection. Interaction code supplies picks and offsets. */
export class SectionCut {
	private currentFrame: SectionFrame | null = null;
	private readonly planes: Map<SectionDirection, OwnedPlane> = new Map();
	private isPaused: boolean = false;

	constructor(private readonly scene: Scene) {}

	get frame(): SectionFrame | null {
		return this.currentFrame;
	}

	get paused(): boolean {
		return this.isPaused;
	}

	/** Replace the cut with a validated face-relative frame. X starts without clipping. */
	start(frame: SectionFrame): void {
		this.clear();
		this.currentFrame = frame;
		this.createPlane('x', frame.axes.x, frame.position, 0);
	}

	/** Add an inactive direction at the scene edge supplied by the caller. */
	addPlane(direction: AdditionalDirection, edgeOffset: number): boolean {
		const frame: SectionFrame | null = this.currentFrame;
		const axis: SectionVector | undefined = frame?.axes[direction];
		if (!frame || !axis || this.isPaused || this.planes.has(direction)) return false;

		const position: SectionVector = offsetSectionPosition(frame.position, axis, edgeOffset);
		if (!position.every(Number.isFinite)) return false;
		this.createPlane(direction, axis, position, edgeOffset);
		return true;
	}

	/** Use the same signed offset for a drag or a slider. Clipping begins on the first movement. */
	movePlane(direction: SectionDirection, offset: number): boolean {
		const frame: SectionFrame | null = this.currentFrame;
		const tracked: OwnedPlane | undefined = this.planes.get(direction);
		if (!frame || !tracked || this.isPaused || offset === tracked.offset) return false;

		const position: SectionVector = offsetSectionPosition(frame.position, tracked.axis, offset);
		if (!position.every(Number.isFinite)) return false;
		tracked.plane.pos = [...position];
		tracked.offset = offset;
		if (tracked.moved) {
			// In xeokit 2.6.114, setting pos alone does not schedule a redraw.
			this.scene.glRedraw();
		} else {
			tracked.moved = true;
			tracked.plane.active = true;
		}
		return true;
	}

	/** Swap the removed half-space, keeping the plane and its original movement axis fixed. */
	reversePlane(direction: SectionDirection): boolean {
		const tracked: OwnedPlane | undefined = this.planes.get(direction);
		if (!tracked?.moved || this.isPaused) return false;

		tracked.plane.flipDir();
		tracked.reversed = !tracked.reversed;
		return true;
	}

	/** Pause or resume clipping while preserving each plane's position and side. */
	setPaused(paused: boolean): void {
		if (!this.currentFrame || paused === this.isPaused) return;
		this.isPaused = paused;
		for (const tracked of this.planes.values()) {
			if (tracked.moved) tracked.plane.active = !paused;
		}
	}

	/** Remove an added direction. X is retained until the entire cut is cleared. */
	removePlane(direction: SectionDirection): boolean {
		const tracked: OwnedPlane | undefined = this.planes.get(direction);
		if (direction === 'x' || !tracked || this.isPaused) return false;

		tracked.plane.destroy();
		this.planes.delete(direction);
		return true;
	}

	/** Read the position and settings for an existing plane without exposing the SDK component. */
	getPlane(direction: SectionDirection): SectionPlaneState | undefined {
		const frame: SectionFrame | null = this.currentFrame;
		const tracked: OwnedPlane | undefined = this.planes.get(direction);
		if (!frame || !tracked) return undefined;
		return {
			position: offsetSectionPosition(frame.position, tracked.axis, tracked.offset),
			offset: tracked.offset,
			reversed: tracked.reversed,
			moved: tracked.moved
		};
	}

	/** Destroy this cut's planes on reset, close, or scene replacement. */
	clear(): void {
		for (const tracked of this.planes.values()) tracked.plane.destroy();
		this.planes.clear();
		this.currentFrame = null;
		this.isPaused = false;
	}

	private createPlane(
		direction: SectionDirection,
		axis: SectionVector,
		position: SectionVector,
		offset: number
	): void {
		const plane: SectionPlane = new SectionPlane(this.scene, {
			pos: [...position],
			// The installed shader discards the half-space opposite to SectionPlane.dir.
			dir: [-axis[0], -axis[1], -axis[2]],
			active: false
		});
		this.planes.set(direction, { plane, axis, offset, reversed: false, moved: false });
	}
}
