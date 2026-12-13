// Transient emphasis for note tools, section-face picking and the scene menu.
// Uses `entity.selected` — a channel `ViewerApp.select()` never touches — so it never fights the
// yellow `.highlighted` used for persistent selection (see viewer-app.ts).

import type { Viewer } from '@xeokit/xeokit-sdk';

// Matches --primary (#0c30a3, see styles.css / measure.ts's MEASURE_COLOR), so a hovered element
// reads as a preview, distinct from a selection (yellow) or an isolate ghost (gray).
const HOVER_COLOR = [0.047, 0.188, 0.639];
const FILL_ALPHA = 0.3;
const EDGE_ALPHA = 0.9;
const SECTION_FADE_MS = 100;
const SECTION_START_ALPHA_FACTOR = 0.35;

type SurfacePicker = (coords: number[]) => string | null;

export class HoverHighlight {
	private readonly listeners = new AbortController();
	private readonly reducedMotion: MediaQueryList = window.matchMedia(
		'(prefers-reduced-motion: reduce)'
	);
	private hoveredId: string | null = null;
	private noteActive = false;
	private menuActive = false;
	private sectionPicker: SurfacePicker | null = null;
	private pendingPointer: PointerEvent | null = null;
	private pickFrame: number | null = null;
	private fadeFrame: number | null = null;

	/**
	 * @param resolveMissed Element under the pointer when `scene.pick` reports nothing — the 2D
	 * fallback, since xeokit cannot pick a drawing's line geometry (see ViewerApp.pick2D).
	 * @param canAnchorNote Applies the same document boundary as a note click.
	 */
	constructor(
		private readonly viewer: Viewer,
		private readonly canvas: HTMLCanvasElement,
		private readonly resolveMissed: SurfacePicker,
		private readonly canAnchorNote: (sceneId: string) => boolean
	) {
		viewer.scene.selectedMaterial.fill = true;
		viewer.scene.selectedMaterial.fillColor = HOVER_COLOR;
		viewer.scene.selectedMaterial.edges = true;
		viewer.scene.selectedMaterial.edgeColor = HOVER_COLOR;
		this.setAlpha(1);

		const noteSubscription: string = viewer.scene.input.on('mousemove', (coords: number[]) => {
			if (!this.noteActive || this.menuActive) return;
			const hit = viewer.scene.pick({ canvasPos: coords });
			const sceneId = hit?.entity ? String(hit.entity.id) : this.resolveMissed(coords);
			this.setPreview(sceneId && this.canAnchorNote(sceneId) ? sceneId : null);
		});
		const { signal } = this.listeners;
		canvas.addEventListener(
			'mouseleave',
			() => {
				if (this.noteActive && !this.menuActive) this.clear();
			},
			{ signal }
		);
		canvas.addEventListener('pointermove', this.queueSectionPick, { signal });
		canvas.addEventListener('pointerleave', this.clearSectionPreview, { signal });
		canvas.addEventListener('pointerdown', this.clearSectionPreview, { signal });
		canvas.addEventListener('pointercancel', this.clearSectionPreview, { signal });
		window.addEventListener('blur', this.clearSectionPreview, { signal });
		this.reducedMotion.addEventListener('change', () => this.finishFade(), { signal });
		viewer.scene.once('destroyed', () => {
			this.listeners.abort();
			viewer.scene.input.off(noteSubscription);
			this.clear();
		});
	}

	/** Arm or disarm the existing note hover. */
	setActive(active: boolean): void {
		if (active === this.noteActive) return;
		this.noteActive = active;
		if (!active && !this.menuActive) this.clear();
	}

	/** While armed, resolve section hover through the same surface picker as the click. */
	setSectionPicker(picker: SurfacePicker | null): void {
		this.clearSectionPreview();
		this.sectionPicker = picker;
	}

	clearSectionPreview = (): void => {
		if (this.sectionPicker && !this.menuActive) this.clear();
	};

	/** Give the scene menu priority over hover until the popover dismisses. */
	setMenuPreview(sceneId: string | null): void {
		this.clear();
		this.menuActive = true;
		this.setPreview(sceneId);
	}

	endMenuPreview(): void {
		this.menuActive = false;
		this.clear();
	}

	clear(): void {
		if (this.pickFrame !== null) cancelAnimationFrame(this.pickFrame);
		this.pickFrame = null;
		this.pendingPointer = null;
		this.setPreview(null);
	}

	private queueSectionPick = (event: PointerEvent): void => {
		if (!this.sectionPicker || this.menuActive || event.pointerType === 'touch') return;
		if (event.buttons !== 0) {
			this.clearSectionPreview();
			return;
		}
		this.pendingPointer = event;
		// Surface picking reads GPU buffers. Use the latest pointer sample once per paint.
		this.pickFrame ??= requestAnimationFrame(this.pickSectionPreview);
	};

	private pickSectionPreview = (): void => {
		this.pickFrame = null;
		const pointer: PointerEvent | null = this.pendingPointer;
		this.pendingPointer = null;
		if (!pointer || !this.sectionPicker || this.menuActive) return;
		const rect: DOMRect = this.canvas.getBoundingClientRect();
		const sceneId: string | null = this.sectionPicker([
			pointer.clientX - rect.left,
			pointer.clientY - rect.top
		]);
		this.setPreview(sceneId, !this.reducedMotion.matches);
	};

	private setPreview(sceneId: string | null, fade = false): void {
		if (sceneId === this.hoveredId) return;
		this.finishFade();
		if (this.hoveredId) {
			const prev = this.viewer.scene.objects[this.hoveredId];
			if (prev) prev.selected = false;
		}
		this.hoveredId = sceneId;
		if (sceneId === null) return;
		const object = this.viewer.scene.objects[sceneId];
		if (!object) return;
		if (fade) this.fadeIn();
		object.selected = true;
	}

	private fadeIn(): void {
		const start: number = performance.now();
		const step = (now: number): void => {
			const progress: number = Math.min(1, Math.max(0, (now - start) / SECTION_FADE_MS));
			const eased: number = 1 - (1 - progress) ** 2;
			this.setAlpha(SECTION_START_ALPHA_FACTOR + (1 - SECTION_START_ALPHA_FACTOR) * eased);
			this.fadeFrame = progress < 1 ? requestAnimationFrame(step) : null;
		};
		this.setAlpha(SECTION_START_ALPHA_FACTOR);
		this.fadeFrame = requestAnimationFrame(step);
	}

	private finishFade(): void {
		if (this.fadeFrame !== null) cancelAnimationFrame(this.fadeFrame);
		this.fadeFrame = null;
		this.setAlpha(1);
	}

	private setAlpha(factor: number): void {
		const material = this.viewer.scene.selectedMaterial;
		material.fillAlpha = FILL_ALPHA * factor;
		material.edgeAlpha = EDGE_ALPHA * factor;
	}
}
