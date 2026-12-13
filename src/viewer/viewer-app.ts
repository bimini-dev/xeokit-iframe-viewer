// Core viewer: xeokit scene + model management + selection + camera + comment markers.
// Ported and consolidated from the V7 reference; the file-input path is gone — models arrive as
// in-memory bytes and the host drives everything else over postMessage (see bridge.ts).

import {
	Viewer,
	DirLight,
	AmbientLight,
	XKTLoaderPlugin,
	type SceneModel,
	type SceneModelEntity
} from '@xeokit/xeokit-sdk';
import { DEFAULT_VIEW_MODE, DEFAULT_VIEWER_APPEARANCE } from '../protocol';
import type {
	CameraState,
	CommentMarker,
	ElementDescriptor,
	ElementProperty,
	FederationModel,
	ModelFormat,
	ModelUnit,
	SceneMenuActionMessage,
	SectionCutChangedMessage,
	SectionCutCommand,
	ViewMode,
	ViewerAppearance,
	ViewerCategoryPresentation,
	ViewerTool,
	ZoomDirection
} from '../protocol';
import { navigationHintKey, t } from '../i18n';
import { ElementContextMenu } from './element-context-menu';
import { GroundGrid, isLightBackground } from './ground-grid';
import { HoverHighlight } from './hover';
import { loadIndexedXkt } from './indexed-xkt-decode';
import {
	buildJsonModel,
	buildXktEntityList,
	readEmbeddedXktViewKind,
	readXktPropertyIdentifiers,
	readXktViewKind
} from './loaders';
import { CommentMarkers, type ResolvedMarker } from './markers';
import { DistanceMeasure } from './measure';
import { applyNativeOpacityFactor } from './native-opacity';
import { findHorizontalFaceBoundary } from './section-face-boundary';
import type { SectionFace } from './section-geometry';
import { SectionTool } from './section-tool';
import { SupplementalModels } from './supplemental-models';
import type { EntityRecord, ModelData, ModelRecord, XktViewKind } from './types';

const MAX_TRANSPARENCY_PERCENT = 100;
const NOTE_CONTEXT_OPACITY = 0.75;
const SUPPLEMENTAL_3D_REQUIRED = 'Supplemental XKT must contain a 3D model.';
type CategoryPresentation = Omit<ViewerCategoryPresentation, 'elementIds'>;

// Progressive zoom: each toolbar click / wheel notch scales the camera distance by this factor
// (≈10% of the current zoom level, so it moves fast at high magnification). MIN is the zoom-out floor.
const ZOOM_STEP_FACTOR = 1.1;
// Ctrl-modified step (≈1% per notch/click), for creeping up on a framing the normal step overshoots.
const FINE_ZOOM_STEP_FACTOR = 1.01;
const MIN_ZOOM_PCT = 10;
// Angle (deg) the target should subtend when framing an element, matching xeokit's default fitFOV.
const FIT_FOV_DEG = 45;
// Fraction of the viewport a freshly framed model spans. Just under 1 so it fills the view without
// touching the edges. Measured against the model's projected extents, not its bounding sphere — a
// sphere circumscribes a wide flat drawing with a lot of empty space, leaving it small on screen.
const FIT_SCREEN_FILL = 0.92;
// far/near ratio for the clip planes. xeokit defaults to near 0.1 / far 10000 and never adapts them,
// which silently clips any large model — a site map tens of km across sits entirely beyond the far
// plane and renders blank. Sized from the framing instead, keeping the ratio modest enough that the
// depth buffer does not z-fight.
const DEPTH_RANGE = 10000;

// Used to classify unmarked geometry and to choose an axis when the user requests a 2D view.
const FLAT_AXIS_RATIO = 0.01;
// Index of the world up-axis, and the fallback lock axis for a model that is not flat (top view).
const WORLD_UP_AXIS = 1;
// Screen-up for a plan view: world -Z. Our exports arrive in xeokit's orientation with the sheet
// lying in the world XZ plane, face up, and its own +Y running along world -Z — so this puts a
// drawing on screen as drawn, +Y up and +X right. A drawing carries no page orientation through XKT,
// so it stays a convention rather than a fact; rotateView turns a sheet that came out differing.
const PLAN_SCREEN_UP: [number, number, number] = [0, 0, -1];
// The 3/4 iso direction the 3D modes frame from, pre-normalised (it never varies).
const ISO_DIR = normalize3([1, 0.75, 1]);
// Seconds for a deliberate camera move. A load cuts instead — see flyToFit.
const FLIGHT_SECONDS = 0.5;
// MouseEvent.buttons bit flags (which buttons are held, as opposed to which one fired the event).
const MOUSE_LEFT = 1;
const MOUSE_RIGHT = 2;
// MouseEvent.button identifies the button that fired the event, independent of the buttons mask.
const PRIMARY_MOUSE_BUTTON = 0;
const SECONDARY_MOUSE_BUTTON = 2;
const RIGHT_CLICK_TOLERANCE_PX = 4;

// Click tolerance for the 2D fallback pick, in pixels. Generous on purpose: a drawing's lines are a
// pixel wide, so an exact hit test would be unusable with a mouse.
const PICK_2D_TOLERANCE_PX = 10;

// Metadata property naming the element's identity in the host's records; see readInstanceGuid.
const INSTANCE_GUID_PROPERTY = 'InstanceGuid';

// Z-up transform (column-major): source (x,y,z) → world (x, z, -y). See V7.
const ZMAT = [1, 0, 0, 0, 0, 0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1];
const YMAT = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

const FILE_COLORS: number[][] = [
	[0.22, 0.53, 0.99],
	[0.25, 0.71, 0.31],
	[0.98, 0.55, 0.14],
	[0.86, 0.2, 0.27],
	[0.61, 0.35, 0.91],
	[0.15, 0.79, 0.82],
	[0.95, 0.85, 0.12],
	[0.94, 0.37, 0.62]
];

export interface ViewerAppCallbacks {
	onModelLoaded: (
		name: string,
		elements: ElementDescriptor[],
		aabb: number[],
		mode: ViewMode,
		includeElementProperties: boolean
	) => void;
	onLoadError: (message: string) => void;
	onElementSelected: (
		elementId: string | null,
		label?: string,
		worldPos?: [number, number, number],
		camera?: CameraState,
		instanceGuid?: string
	) => void;
	onSceneMenuAction: (message: SceneMenuActionMessage) => void;
	onSectionCutChanged: (message: SectionCutChangedMessage) => void;
	onCommentMarkerClicked: (id: string, elementId: string | null, camera: CameraState) => void;
	onNotePlaced: (
		mode: 'element' | 'point',
		elementId: string | null,
		label: string | undefined,
		worldPos: [number, number, number] | undefined,
		camera: CameraState
	) => void;
	onNotePlacementCancelled: () => void;
	onCameraChanged: (camera: CameraState) => void;
	onZoomChanged: (percent: number) => void;
}

/** An explicit camera pose, in xeokit world coordinates. */
interface CameraPose {
	eye: [number, number, number];
	look: [number, number, number];
	up: [number, number, number];
}

export interface ViewerAppElements {
	// The in-iframe tree/info/stat panel was removed — the host renders an equivalent outside the
	// iframe. The viewer owns the canvas and the overlays that respond to its pointer events.
	canvas: HTMLCanvasElement;
	elementMenu: HTMLElement;
	// The navigation hint overlay, retitled when the view lock takes rotation away.
	hint?: HTMLElement | null;
}

interface IndexedModelAttempt {
	modelId: string;
	controller: AbortController;
	uid?: number;
}

export class ViewerApp {
	private viewer: Viewer;
	private xktLoader: XKTLoaderPlugin;
	private markers: CommentMarkers;
	private measure: DistanceMeasure;
	private hover: HoverHighlight;
	private elementMenu: ElementContextMenu;
	private readonly sectionTool: SectionTool;
	private readonly groundGrid: GroundGrid;
	private appearance: Readonly<ViewerAppearance> = DEFAULT_VIEWER_APPEARANCE;
	private sceneElementActionsEnabled: boolean = false;
	private mouseUpButton: number = PRIMARY_MOUSE_BUTTON;
	private primaryCanvasRelease: boolean = false;
	// What a click does. While measuring, element picking (and the comment pins) stay out of the way
	// so a measurement click never doubles as a selection.
	private tool: ViewerTool = 'select';

	private models: ModelRecord[] = [];
	private readonly supplementalModels = new SupplementalModels(
		(bytes, signal) => this.loadHiddenSupplementalXkt(bytes, signal),
		() => this.viewer.scene.glRedraw()
	);
	private documentFederationReady = false;
	private sceneLoad: AbortController | null = null;
	private readonly indexedAttempts = new Map<string, IndexedModelAttempt>();
	private readonly xktByModel = new WeakMap<SceneModel, ArrayBuffer>();
	private index = new Map<string, { e: EntityRecord; m: ModelRecord }>(); // sceneId → …
	private elemToScene = new Map<string, string>(); // elementId → sceneId
	private hiddenSceneIds = new Set<string>();
	private categoryPresentation = new Map<string, CategoryPresentation>();
	private isolating = false;
	private selectedId: string | null = null;
	// Scene objects currently highlighted for the selection. One for a leaf; the whole geometric
	// subtree for a group selection driven from the host's model tree.
	private highlightedSceneIds: string[] = [];
	private seq = 0;
	// How the model is presented, and the single source of truth for orientation and rotation locking.
	// Re-derived on every load — a document opens 2D or 3D on its own geometry, so a mode chosen for
	// the previous one never carries over. Defaults to Y-up (DEFAULT_VIEW_MODE): our XKT exports
	// already arrive in xeokit's orientation, so a model loads upright without a manual switch.
	private mode: ViewMode = DEFAULT_VIEW_MODE;

	/** Rotation disabled (the fixed 2D view). */
	private get viewLocked(): boolean {
		return this.mode === '2d';
	}

	/** Whether the model needs ZMAT to reach xeokit's Y-up world. */
	private get zUp(): boolean {
		return isZUpMode(this.mode);
	}
	// Magnification shown in the host toolbar is derived from the live camera distance: the eye→look
	// distance at the fit view is 100%, and percent = fitDistance / currentDistance * 100. This keeps
	// the toolbar honest through wheel, buttons, fly-to and camera restores alike.
	private fitDistance = 0;
	private fitReady = false;
	// Bounding-sphere radius of the framed model, and the camera distance the clip planes were last
	// sized for. The frustum follows the zoom (see updateClipPlanes); 0 forces the next update.
	private modelRadius = 0;
	private clipDistance = 0;
	// Quarter turns clockwise applied to the fixed view's screen-up, 0–3. Which way is up on a drawing
	// is a convention the viewer guesses (PLAN_SCREEN_UP), so the user can turn it. Reset per model.
	private planTurns = 0;
	private lastZoomPercent = 100;
	private cameraThrottle = 0;
	private cameraTrailTimer: ReturnType<typeof setTimeout> | null = null;

	constructor(
		private els: ViewerAppElements,
		private cb: ViewerAppCallbacks
	) {
		this.viewer = new Viewer({
			canvasElement: els.canvas,
			transparent: true,
			dtxEnabled: true,
			saoEnabled: true,
			backgroundColor: [1, 1, 1]
		});
		this.groundGrid = new GroundGrid(this.viewer.scene);

		this.viewer.scene.clearLights();
		new AmbientLight(this.viewer.scene, { color: [1, 1, 1], intensity: 0.3 });
		// xeokit's DirLightConfiguration.d.ts wrongly restricts `space` to 'view' | 'space'; the SDK
		// actually honours 'view' | 'world' (see DirLight.js and the DirLight class docs). We build the
		// configs with the correct type and assert past the upstream mistake at the constructor.
		type DirLightCfg = {
			dir: number[];
			color: number[];
			intensity: number;
			space: 'view' | 'world';
		};
		type DirLightArg = ConstructorParameters<typeof DirLight>[1];
		const dirLights: DirLightCfg[] = [
			{ dir: [-0.6, -1, -0.5], color: [1.0, 0.95, 0.88], intensity: 0.9, space: 'world' },
			{ dir: [0.8, -0.4, 0.7], color: [0.4, 0.5, 0.7], intensity: 0.5, space: 'world' }
		];
		for (const cfg of dirLights) new DirLight(this.viewer.scene, cfg as unknown as DirLightArg);

		this.viewer.cameraControl.mouseWheelDollyRate = 0; // custom wheel zoom below
		this.viewer.scene.backfaces = true;
		this.viewer.scene.linesMaterial.lineWidth = 1.5;
		this.viewer.scene.edgeMaterial.edgeWidth = 1.5;

		// "Isolate" ghosts the rest of the model via X-ray: a faint fill, no edges — barely visible.
		this.viewer.scene.xrayMaterial.fill = true;
		this.viewer.scene.xrayMaterial.fillColor = [0.72, 0.72, 0.78];
		this.viewer.scene.xrayMaterial.fillAlpha = 0.05;
		this.viewer.scene.xrayMaterial.edges = false;

		this.xktLoader = new XKTLoaderPlugin(this.viewer);

		this.viewer.camera.eye = [20, 15, 20];
		this.viewer.camera.look = [0, 0, 0];
		// Always Y-up: ZMAT maps Z-up source data into xeokit's Y-up world (matches camera.worldUp).
		this.viewer.camera.up = [0, 1, 0];

		this.hover = new HoverHighlight(
			this.viewer,
			els.canvas,
			(coords) => (this.viewLocked ? this.pick2D(coords).sceneId : null),
			(sceneId) => this.canAnchorNote(sceneId)
		);
		this.sectionTool = new SectionTool({
			canvas: els.canvas,
			viewer: this.viewer,
			hover: this.hover,
			getVisibleBounds: () =>
				combineAabbs(
					Object.values(this.viewer.scene.visibleObjects).filter((object) => object.clippable)
				),
			pickSurface: (canvasPos) =>
				this.supplementalModels.withSurfacePicking(() =>
					this.viewer.scene.pick({ canvasPos, pickSurface: true, pickSurfaceNormal: true })
				),
			getHorizontalBoundary: (id, face, signal) => this.getHorizontalBoundary(id, face, signal),
			onChanged: cb.onSectionCutChanged
		});
		this.markers = new CommentMarkers(this.viewer, (id, elementId) => {
			// Only the select tool opens a pin: while measuring or placing a note, a click on a pin is
			// meant for that tool, not for the thread behind the pin.
			if (this.tool !== 'select') return;
			this.sectionTool.pauseForNote();
			this.cb.onCommentMarkerClicked(id, elementId, this.cameraState());
		});
		this.measure = new DistanceMeasure(this.viewer, els.canvas, () => this.viewLocked);
		this.elementMenu = new ElementContextMenu(els.elementMenu, cb.onSceneMenuAction, () =>
			this.hover.endMenuPreview()
		);

		this.initCanvas();
		this.initPan();
		this.initSceneElementMenu();
		this.initPicking();
		this.initCameraEvents();
	}

	// ── Public API (called by the bridge) ──────────────────────────────────────

	/** Offer only the scene actions the embedding host handles. */
	setSceneMenuEnabled(elementActions: boolean, resetActions: boolean): void {
		this.sceneElementActionsEnabled = elementActions;
		if (!elementActions) this.elementMenu.close();
		this.elementMenu.setResetActionsEnabled(elementActions && resetActions);
	}

	setSceneNoteActionsEnabled(enabled: boolean): void {
		this.elementMenu.setNoteActionsEnabled(enabled);
	}

	applySectionCutCommand(command: SectionCutCommand): void {
		if (!command) return;
		if ((command.action === 'open' || command.action === 'reset') && this.canCutScene()) {
			this.cancelNotePlacement();
			this.setTool('select');
			this.elementMenu.close();
		}
		this.sectionTool.command(command);
	}

	async loadModel(
		bytes: ArrayBuffer,
		format: ModelFormat,
		name: string,
		options: { includeElementProperties?: boolean; propertyIdentifierField?: string } = {}
	): Promise<void> {
		const { includeElementProperties = false, propertyIdentifierField } = options;
		const signal = this.beginSceneLoad();
		try {
			if (format === 'xkt') {
				await this.loadXkt(bytes, name, {
					propertyIdentifierField: includeElementProperties ? propertyIdentifierField : undefined,
					signal
				});
			} else await this.loadJson(bytes, name);
			if (signal.aborted) return;
			this.presentScene(name, includeElementProperties);
			this.documentFederationReady = format === 'xkt' && !this.viewLocked;
		} catch (e: unknown) {
			if (!signal.aborted) this.cb.onLoadError(e instanceof Error ? e.message : String(e));
		} finally {
			this.finishSceneLoad(signal);
		}
	}

	/**
	 * Replace the scene with several models that already share one world coordinate system, then frame
	 * the combined scene once. Object ids are prefixed per model so the same id in two files cannot
	 * collide. A failure drops any model that did load, so the host never sees a partial federation.
	 */
	async loadFederation(
		models: FederationModel[],
		options: { includeElementProperties?: boolean; propertyIdentifierField?: string } = {}
	): Promise<void> {
		const { includeElementProperties = false, propertyIdentifierField } = options;
		const signal = this.beginSceneLoad();
		try {
			for (const model of models) {
				if (signal.aborted) return;
				if (model.format === 'xkt') {
					await this.loadXkt(model.bytes, model.name, {
						hostModelId: model.modelId,
						globalizeObjectIds: true,
						propertyIdentifierField: includeElementProperties ? propertyIdentifierField : undefined,
						signal
					});
				} else {
					await this.loadJson(model.bytes, model.name, model.modelId);
				}
			}
			if (signal.aborted) return;
			const name = models.map((model) => model.name).join(', ');
			this.presentScene(name, includeElementProperties);
		} catch (e: unknown) {
			if (!signal.aborted) {
				this.clearModel();
				this.cb.onLoadError(e instanceof Error ? e.message : String(e));
			}
		} finally {
			this.finishSceneLoad(signal);
		}
	}

	/** Replace the scene and hold the canvas until the new primary model is framed. */
	private beginSceneLoad(): AbortSignal {
		this.clearModel();
		this.sceneLoad = new AbortController();
		// Keep the canvas's layout box for ResizeObserver while the current camera is stale.
		this.els.canvas.style.visibility = 'hidden';
		return this.sceneLoad.signal;
	}

	private finishSceneLoad(signal: AbortSignal): void {
		if (this.sceneLoad?.signal !== signal) return;
		this.sceneLoad = null;
		this.els.canvas.style.visibility = '';
		this.sectionTool.setAvailable(this.canCutScene());
	}

	private canCutScene(): boolean {
		return (
			this.sceneLoad === null &&
			!this.viewLocked &&
			// Batched XKT meshes can render while SceneModel.numTriangles remains zero.
			this.models.some(
				(model) => model.xktViewKind !== '2d' && Object.keys(model.sm.objects).length > 0
			)
		);
	}

	/** Add display-only geometry without reindexing elements, fitting, or changing the primary scene. */
	loadSupplementalModel(modelId: string, bytes: ArrayBuffer): Promise<'loaded' | 'canceled'> {
		if (!this.documentFederationReady) {
			return Promise.reject(new Error('A 3D document preview must be loaded first.'));
		}
		return this.supplementalModels.load(modelId, bytes);
	}

	removeSupplementalModel(modelId: string): void {
		this.supplementalModels.remove(modelId);
		this.sectionTool.presentationChanged();
	}

	/** Append a selectable XKT while keeping the existing scene, camera and selection. */
	async loadIndexedModel(
		attemptId: string,
		modelId: string,
		name: string,
		bytes: ArrayBuffer,
		propertyIdentifierField?: string
	): Promise<ElementDescriptor[] | null> {
		if (
			!attemptId ||
			!modelId ||
			this.sceneLoad ||
			(this.models.length > 0 && !this.documentFederationReady && !this.indexedAttempts.size) ||
			this.indexedAttempts.has(attemptId) ||
			Array.from(this.indexedAttempts.values()).some((attempt) => attempt.modelId === modelId) ||
			Object.hasOwn(this.viewer.scene.models, modelId)
		) {
			throw new Error('Invalid indexed model load.');
		}
		const attempt: IndexedModelAttempt = { modelId, controller: new AbortController() };
		this.indexedAttempts.set(attemptId, attempt);
		try {
			const model: ModelRecord | null = await this.loadXkt(bytes, name, {
				hostModelId: modelId,
				globalizeObjectIds: true,
				propertyIdentifierField,
				initiallyHidden: true,
				signal: attempt.controller.signal
			});
			if (!model || attempt.controller.signal.aborted) return null;
			attempt.uid = model.uid;
			if (!Object.keys(model.sm.objects).length) throw new Error('The XKT contains no geometry.');
			if (this.zUp) model.sm.matrix = ZMAT;
			this.reindex();
			this.updateSceneSao();
			return this.elementDescriptors(true, [model]);
		} catch (error: unknown) {
			if (attempt.controller.signal.aborted) return null;
			this.removeIndexedModel(attemptId);
			// A synchronous SDK parse error may leave a scene object before a record exists.
			this.viewer.scene.models[modelId]?.destroy();
			throw error;
		}
	}

	removeIndexedModel(attemptId: string): void {
		const attempt: IndexedModelAttempt | undefined = this.indexedAttempts.get(attemptId);
		if (!attempt) return;
		this.indexedAttempts.delete(attemptId);
		attempt.controller.abort();
		if (attempt.uid !== undefined) this.removeModel(attempt.uid);
		this.sectionTool.setAvailable(this.canCutScene());
		this.sectionTool.presentationChanged();
	}

	fitIndexedModels(): ViewMode {
		if (
			this.documentFederationReady ||
			!this.indexedAttempts.size ||
			!this.models.some((model) => model._visible !== false)
		) {
			return this.mode;
		}
		this.planTurns = 0;
		this.applyMode(this.initialViewMode());
		this.applyUpAxis();
		this.reframe(false);
		this.sectionTool.setAvailable(this.canCutScene());
		this.viewer.scene.render();
		return this.mode;
	}

	/** Index, orient and frame whatever is currently loaded, then report it to the host. */
	private presentScene(name: string, includeElementProperties = false): void {
		this.reindex();
		this.updateSceneSao();
		// A turn corrects one drawing's sheet orientation; it should not follow the next document.
		this.planTurns = 0;
		this.applyMode(this.initialViewMode());
		if (this.zUp) this.applyUpAxis();
		// Cut straight to the fit view: the model appears already framed, rather than swinging in
		// from the camera's start pose.
		this.reframe(false);
		// Draw the framed view into the canvas before uncovering it. The buffer still holds the last
		// frame drawn while streaming — at the old camera — and 'loaded' can fire from inside the
		// viewer's own tick, so the redraw for this frame may already be behind us. Unforced: the
		// forced form also drains xeokit's deferred-task queue with no time budget, which right after
		// a large model streams in is an unbounded stall.
		this.viewer.scene.render();
		this.cb.onModelLoaded(
			name,
			this.elementDescriptors(includeElementProperties),
			this.viewer.scene.aabb,
			this.mode,
			includeElementProperties
		);
	}

	/** Honor marked XKT exports and use the original scene bounds for undecided scenes. */
	private initialViewMode(): ViewMode {
		if (this.models.some((model) => model.xktViewKind === '3d')) return '3d-y-up';
		if (this.hasOnlyDrawings() || detectFlatAxis(this.viewer.scene.aabb) >= 0) return '2d';

		// Marked exports are already Y-up. Keep the previous orientation only for unmarked scenes.
		const preserveZUp = this.zUp && this.models.every((model) => model.xktViewKind === undefined);
		return preserveZUp ? '3d-z-up' : '3d-y-up';
	}

	clearModel(): void {
		this.groundGrid.hide();
		this.sectionTool.setAvailable(false);
		this.sceneLoad?.abort();
		this.sceneLoad = null;
		for (const attempt of this.indexedAttempts.values()) attempt.controller.abort();
		this.indexedAttempts.clear();
		this.els.canvas.style.visibility = '';
		this.documentFederationReady = false;
		this.supplementalModels.clear();
		this.elementMenu.close();
		this.elementMenu.setIsolation(false, []);
		this.elementMenu.setHasHiddenElements(false);
		this.select(null);
		this.hover.clear();
		this.markers.clear();
		// A measurement is anchored in world space; it would hang in the void without its geometry.
		this.measure.clear();
		for (const m of this.models) m.sm.destroy();
		this.models = [];
		this.hiddenSceneIds.clear();
		this.categoryPresentation.clear();
		this.isolating = false;
		this.updateSceneSao();
		this.reindex();
	}

	private updateSceneSao(): void {
		// In a federation, the per-model setting excludes drawings from the SAO pass.
		this.viewer.scene.sao.enabled = !this.hasOnlyDrawings();
	}

	private hasOnlyDrawings(): boolean {
		return this.models.length > 0 && this.models.every((model) => model.xktViewKind === '2d');
	}

	selectElement(elementId: string | null, memberIds?: string[]): void {
		if (!elementId) {
			this.select(null);
			return;
		}
		const sceneId = this.elemToScene.get(elementId) ?? elementId;
		// For a group the host passes its geometric descendants; a leaf omits it (highlights itself).
		const members = memberIds?.length ? this.resolveSceneObjects(memberIds) : undefined;
		this.select(sceneId, undefined, members);
	}

	focusElement(elementId: string, memberIds?: string[]): void {
		const ids = memberIds?.length ? memberIds : [elementId];
		const objs = this.resolveSceneObjects(ids).map((sid) => this.viewer.scene.objects[sid]);
		const aabb = combineAabbs(objs);
		if (aabb) this.flyToAabb(aabb);
	}

	/**
	 * Highlight and frame the entity whose InstanceGuid matches the host record.
	 * Properties stay in the viewer; the host only sends the guid it stored at acceptance.
	 */
	focusInstance(modelId: string | undefined, instanceId: string): void {
		const entity = this.findInstance(modelId, instanceId);
		if (!entity) return;
		this.selectElement(entity.id);
		this.focusElement(entity.id);
	}

	private findInstance(modelId: string | undefined, instanceId: string): EntityRecord | undefined {
		const wanted = instanceId.trim().toLowerCase();
		if (!wanted) return undefined;
		for (const model of this.models) {
			if (modelId && model.hostModelId !== modelId) continue;
			if (!modelId && this.documentFederationReady && model.hostModelId) continue;
			for (const entity of model.entities) {
				const guid = readInstanceGuid(entity.properties)?.toLowerCase();
				if (guid === wanted) return entity;
			}
		}
		return undefined;
	}

	/** Fly to frame an AABB, keeping the current view direction. */
	private flyToAabb(aabb: number[]): void {
		const center = aabbCenter3(aabb);
		if (!center) return;
		// Bounding-sphere radius of the AABB, and the distance at which it subtends FIT_FOV_DEG.
		const rx = (aabb[3] - aabb[0]) / 2;
		const ry = (aabb[4] - aabb[1]) / 2;
		const rz = (aabb[5] - aabb[2]) / 2;
		const radius = Math.sqrt(rx * rx + ry * ry + rz * rz);
		const dist =
			radius > 0 ? radius / Math.sin((FIT_FOV_DEG / 2) * (Math.PI / 180)) : this.fitDistance;

		// Keep the current eye→look direction.
		const eye = this.viewer.camera.eye;
		const look = this.viewer.camera.look;
		let dx = eye[0] - look[0];
		let dy = eye[1] - look[1];
		let dz = eye[2] - look[2];
		const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
		if (len < 1e-6) {
			dx = 0;
			dy = 0;
			dz = 1;
		} else {
			dx /= len;
			dy /= len;
			dz /= len;
		}
		const up = this.viewer.camera.up;
		this.viewer.cameraFlight.flyTo({
			eye: [center[0] + dx * dist, center[1] + dy * dist, center[2] + dz * dist],
			look: [center[0], center[1], center[2]],
			up: [up[0], up[1], up[2]]
		});
	}

	/** Map host element ids to the scene-object ids that actually carry geometry. */
	private resolveSceneObjects(elementIds: readonly string[]): string[] {
		const out: string[] = [];
		for (const id of elementIds) {
			const sceneId = this.elemToScene.get(id) ?? id;
			const object = this.viewer.scene.objects[sceneId];
			if (object && !this.supplementalModels.hasObject(object)) out.push(sceneId);
		}
		return out;
	}

	setCamera(camera: CameraState): void {
		this.sectionTool.pauseForNote();
		// The host stores camera state canonical; rotate into the current world space before flying.
		const eye = toWorldVec(camera.eye, this.zUp);
		const look = toWorldVec(camera.look, this.zUp);
		if (this.viewLocked) {
			// A saved view carries whatever orientation it was captured at, which may predate the lock.
			// Keep its target and distance but square the camera up with the lock axis: with rotation
			// disabled, a tilted restore would leave the user stuck. Not a fit, so the baseline stands.
			this.moveCamera(this.axisPose(look, dist3(eye, look) || this.fitDistance), true);
			return;
		}
		// Brief animated travel to the target view (keeps spatial context) rather than a hard cut.
		this.moveCamera({ eye, look, up: toWorldVec(camera.up, this.zUp) }, true);
	}

	/**
	 * Zoom progressively: `in`/`out` scale the camera distance by a fixed factor (≈10% of the current
	 * level per step, so it moves quickly at high magnification), `reset` returns to the 100% fit
	 * distance. `fine` (Ctrl held) uses a much smaller factor for precise framing. The new percentage
	 * is reported to the host by the camera-move handler. Used by both the toolbar buttons and the
	 * mouse wheel.
	 *
	 * `canvasPos` (the wheel does, the toolbar buttons do not) anchors the zoom under the pointer
	 * instead of the view centre, so magnifying walks towards what is being pointed at. Without it,
	 * deep zoom on a model whose content sits off-centre closes in on empty space, and panning out to
	 * find the geometry takes an impractical drag — pan speed shrinks with the camera distance.
	 */
	zoomStep(direction: ZoomDirection, fine: boolean = false, canvasPos?: number[]): void {
		if (this.fitDistance <= 0) return;
		if (direction === 'reset') {
			this.setCameraDistance(this.fitDistance);
			return;
		}
		const dist = this.cameraDistance();
		if (dist <= 0) return;
		const factor = fine ? FINE_ZOOM_STEP_FACTOR : ZOOM_STEP_FACTOR;
		const next = dist * (direction === 'in' ? 1 / factor : factor);
		// Never zoom out past the floor (largest allowed distance = fitDistance / (MIN%/100)).
		const target = Math.min(next, (this.fitDistance * 100) / MIN_ZOOM_PCT);
		if (target === dist) return;
		// Drag and wheel input both update the pose directly. Xeokit computes the new view on its
		// next tick, so wheel input needs no separate animation or trailing redraws.
		if (canvasPos) this.viewer.cameraFlight.stop();
		this.setCameraDistance(target, canvasPos ? this.pointerTarget(canvasPos) : undefined);
	}

	/** Live eye→look distance. */
	private cameraDistance(): number {
		return dist3(this.viewer.camera.eye, this.viewer.camera.look);
	}

	/** Magnification derived from the live camera distance (100% = the fit view). */
	private currentZoomPercent(): number {
		const dist = this.cameraDistance();
		if (this.fitDistance <= 0 || dist <= 0) return 100;
		return Math.max(MIN_ZOOM_PCT, Math.round((this.fitDistance / dist) * 100));
	}

	/**
	 * Scale the camera in or out so the eye→look distance becomes `dist`, about `anchor` (defaulting to
	 * the target). Moving eye and look together about the anchor leaves the view direction untouched —
	 * so this is safe under the 2D lock — and keeps the anchor fixed on screen, because its offset from
	 * the view axis and its depth scale by the same factor.
	 */
	private setCameraDistance(dist: number, anchor?: number[]): void {
		const cur = this.cameraDistance();
		if (cur <= 1e-6 || dist <= 0) return;
		const factor = dist / cur;
		const camera = this.viewer.camera;
		// Snapshot: assigning `eye` writes through the same array the getter handed us.
		const eye = [camera.eye[0], camera.eye[1], camera.eye[2]];
		const look = [camera.look[0], camera.look[1], camera.look[2]];
		const pivot = anchor ?? look;
		camera.eye = [
			pivot[0] + (eye[0] - pivot[0]) * factor,
			pivot[1] + (eye[1] - pivot[1]) * factor,
			pivot[2] + (eye[2] - pivot[2]) * factor
		];
		// Only when anchored off-axis does the target actually move; skip the redundant write otherwise.
		if (anchor) {
			camera.look = [
				pivot[0] + (look[0] - pivot[0]) * factor,
				pivot[1] + (look[1] - pivot[1]) * factor,
				pivot[2] + (look[2] - pivot[2]) * factor
			];
		}
	}

	/**
	 * The world point under a canvas position, taken on the plane through the current target — which in
	 * the 2D view is the drawing's own plane. Deliberately not a surface pick: zooming happens over
	 * empty space at least as often as over geometry (that is the case this exists for, and a pick
	 * returns nothing there), and picking on every wheel notch is far more expensive.
	 */
	private pointerTarget(canvasPos: number[]): [number, number, number] | undefined {
		const canvas = this.els.canvas;
		const width = canvas.clientWidth;
		const height = canvas.clientHeight;
		if (width <= 0 || height <= 0) return undefined;
		const look = this.viewer.camera.look;
		const { right, up } = this.viewAxes();
		const { tanHalfFov, aspect } = this.viewportFov();
		// Half the view's world extent at the target plane, then the pointer's offset within it.
		const halfHeight = this.cameraDistance() * tanHalfFov;
		const dx = ((canvasPos[0] / width) * 2 - 1) * halfHeight * aspect;
		const dy = (1 - (canvasPos[1] / height) * 2) * halfHeight;
		return [
			look[0] + right[0] * dx + up[0] * dy,
			look[1] + right[1] * dx + up[1] * dy,
			look[2] + right[2] * dx + up[2] * dy
		];
	}

	/**
	 * Record the framing distance as the 100% baseline. Taken from the distance the fit was computed
	 * for, not from the camera on arrival: xeokit's `flyTo`/`jumpTo` both call `stop()` on entry, and
	 * `stop()` fires the pending arrival callback wherever the camera currently is — so a fit flight
	 * interrupted by a pin click or an element zoom would otherwise bake a mid-flight pose in as 100%.
	 */
	private setFitBaseline(dist: number): void {
		this.fitDistance = dist;
		this.fitReady = true;
	}

	/** Emit the derived magnification to the host whenever it changes (any camera move). */
	private maybeEmitZoom(): void {
		if (!this.fitReady) return;
		const percent = this.currentZoomPercent();
		if (percent === this.lastZoomPercent) return;
		this.lastZoomPercent = percent;
		this.cb.onZoomChanged(percent);
	}

	setCommentMarkers(markers: CommentMarker[]): void {
		const resolved: ResolvedMarker[] = [];
		for (const marker of markers) {
			const elementId = marker.elementId ?? null;
			// A marker must have an identity to be reported back on click; the element id is the fallback
			// for hosts that pin at most one marker per element.
			const id = marker.id ?? elementId;
			if (!id) continue;
			if (marker.anchor) {
				// The host stores anchors canonical; rotate into the current world space to place them.
				// Nothing is looked up here, so a purely spatial marker renders even with no element.
				resolved.push({ id, elementId, worldPos: toWorldVec(marker.anchor, this.zUp) });
				continue;
			}
			// No stored anchor: fall back to the object's current-world AABB centre (already world space).
			const sceneId = elementId ? this.elemToScene.get(elementId) : undefined;
			const obj = sceneId ? this.viewer.scene.objects[sceneId] : null;
			const center = aabbCenter(obj);
			if (center) resolved.push({ id, elementId, worldPos: center });
		}
		this.markers.set(resolved);
	}

	/** Mark one comment marker as current; `null` clears it. */
	setSelectedMarker(id: string | null): void {
		this.markers.setSelected(id);
	}

	/** Mark one comment marker as transiently hovered; `null` clears the hover pulse. */
	setHoveredMarker(id: string | null): void {
		this.markers.setHovered(id);
	}

	/**
	 * X-ray model objects outside the given isolation set. An empty set restores their appearance.
	 * Update even invisible objects so showing an element or model preserves the active isolation.
	 */
	isolateElements(elementIds: string[] | null, activeTargetIds: string[] = []): void {
		const isolationActive: boolean = (elementIds?.length ?? 0) > 0;
		this.elementMenu.setIsolation(isolationActive, activeTargetIds);
		const scene = this.viewer.scene;
		const isolatedIds = new Set(this.resolveSceneObjects(elementIds ?? []));
		if (isolatedIds.size === 0) {
			if (scene.xrayedObjectIds.length) scene.setObjectsXRayed(scene.xrayedObjectIds, false);
		} else {
			scene.setObjectsXRayed(
				scene.objectIds.filter(
					(id) => !isolatedIds.has(id) && !this.supplementalModels.hasObject(scene.objects[id])
				),
				true
			);
			scene.setObjectsXRayed([...isolatedIds], false);
		}

		// X-ray handles the ghost pass. Restore native material alpha during isolation, then
		// reapply the sliders on exit. Hard hides are enforced in either mode.
		const wasIsolating = this.isolating;
		this.isolating = isolatedIds.size > 0;
		if (this.isolating === wasIsolating) return;
		for (const model of this.models) this.applyModelPresentation(model);
	}

	/**
	 * Switch what a click does: pick elements, measure a distance between two picked points, or
	 * anchor a note. Leaving the measure tool discards the segment on screen.
	 */
	setTool(tool: ViewerTool): void {
		if (tool === this.tool) return;
		const wasPlacingNote = this.isNoteTool(this.tool);
		const placingNote = this.isNoteTool(tool);
		if (tool === 'notePoint') this.sectionTool.pauseForNote();
		else if (tool !== 'select' && this.sectionTool.pickingFace) this.sectionTool.close();
		this.elementMenu.close();
		this.tool = tool;
		this.measure.setActive(tool === 'measure');
		this.hover.setActive(placingNote);
		this.els.canvas.toggleAttribute('data-note-placement', placingNote);
		if (wasPlacingNote !== placingNote) {
			for (const model of this.models) {
				if (model.hostModelId) this.applyModelPresentation(model);
			}
		}
	}

	private isNoteTool(tool: ViewerTool): boolean {
		return tool === 'noteElement' || tool === 'notePoint';
	}

	private cancelNotePlacement(): void {
		if (!this.isNoteTool(this.tool)) return;
		this.setTool('select');
		this.cb.onNotePlacementCancelled();
	}

	/** Set the unit the model's coordinates are authored in (drives real measured lengths). */
	setModelUnit(unit: ModelUnit): void {
		this.measure.setModelUnit(unit);
	}

	setAppearance(appearance: ViewerAppearance): void {
		if (
			typeof appearance?.showGroundGrid !== 'boolean' ||
			typeof appearance.backgroundColor !== 'string' ||
			!/^#[0-9a-f]{6}$/i.test(appearance.backgroundColor)
		) {
			return;
		}
		this.appearance = appearance;
		// The WebGL canvas is transparent. Color the scene backdrop without changing the viewer chrome.
		this.els.canvas.style.backgroundColor = appearance.backgroundColor;
		this.refreshGroundGrid();
	}

	private refreshGroundGrid(): void {
		if (!this.appearance.showGroundGrid || !this.models.some((model) => model._visible !== false)) {
			this.groundGrid.hide();
			return;
		}
		this.groundGrid.show(this.frameAabb(), isLightBackground(this.appearance.backgroundColor));
	}

	showAll(): void {
		for (const model of this.models) {
			if (model._visible === false) continue;
			this.applyModelPresentation(model);
		}
	}

	fitAll(): void {
		this.viewer.cameraFlight.flyTo(this.viewer.scene);
	}

	resetCamera(): void {
		this.viewer.camera.eye = [20, 15, 20];
		this.viewer.camera.look = [0, 0, 0];
		// Always Y-up: ZMAT maps Z-up source data into xeokit's Y-up world (matches camera.worldUp).
		this.viewer.camera.up = [0, 1, 0];
	}

	/**
	 * Switch how the model is presented: the fixed 2D view, or 3D orbiting with Y or Z up. Rotates the
	 * loaded models when the up-axis changes, and re-frames for the new mode either way.
	 *
	 * `2d` is anchored to Y-up, and has to be anchored to something: the two orientations put different
	 * axes on screen-up, so without a fixed choice the same drawing would face two different ways
	 * depending on which 3D mode preceded it. Y-up is the correct anchor because our XKT exports already
	 * arrive in xeokit's native orientation, a drawing laid out in the file's XZ plane, face up.
	 * Anchoring to Z-up applied ZMAT on top of that: the sheet ended up facing away with the camera
	 * behind it, so a drawing opened mirrored and turned.
	 */
	setViewMode(mode: ViewMode): void {
		if (mode === this.mode) return;
		// The picked frame is in the old scene's world coordinates.
		this.sectionTool.close();
		const reorients = this.zUp !== isZUpMode(mode);
		this.applyMode(mode);
		if (reorients) {
			this.applyUpAxis();
			// The measured points are world-space and do not travel with the rotated model — drop the
			// segment rather than leaving it pointing at the wrong place.
			this.measure.clear();
		}
		// Re-frame for the new mode. The host re-sends comment markers, whose anchors move with the model.
		this.reframe();
		this.sectionTool.setAvailable(this.canCutScene());
	}

	/**
	 * Adopt a mode: `2d` disables camera rotation while leaving panning and zooming live, the 3D modes
	 * restore orbiting. Does not move the camera — callers re-frame.
	 */
	private applyMode(mode: ViewMode): void {
		this.mode = mode;
		// xeokit's planView nav mode is precisely "rotation disabled" — pan and dolly keep working.
		this.viewer.cameraControl.navMode = this.viewLocked ? 'planView' : 'orbit';
		// Keep `data-i18n` truthful, so a later re-run of applyStaticI18n cannot revert the wording.
		const key: string = navigationHintKey(this.viewLocked);
		if (this.els.hint) {
			this.els.hint.dataset.i18n = key;
			this.els.hint.textContent = t(key);
		}
	}

	/** Rotate loaded models into the current mode's up-axis. */
	private applyUpAxis(): void {
		const matrix = this.zUp ? ZMAT : YMAT;
		for (const m of this.models) m.sm.matrix = matrix;
		this.supplementalModels.setMatrix(matrix);
	}

	/**
	 * World axis the locked camera looks down: the model's flat axis, or the up-axis (a top view) when
	 * it has none. Derived on demand rather than stored — it moves with the model whenever the up-axis
	 * rotation is re-applied, and a stale copy would frame a drawing edge-on.
	 */
	private lockAxis(): number {
		if (this.hasOnlyDrawings()) return WORLD_UP_AXIS;
		const flat = detectFlatAxis(this.frameAabb());
		return flat >= 0 ? flat : WORLD_UP_AXIS;
	}

	/** Re-frame the visible models for the current mode, re-establishing the 100% zoom baseline. */
	private reframe(animate: boolean = true): void {
		if (!this.models.some((model) => model._visible !== false)) return;
		this.fitReady = false;
		this.flyToFit(this.frameAabb(), animate);
		this.refreshGroundGrid();
	}

	/**
	 * Bounds to frame. With every model visible this is the scene bounds, so a single document frames
	 * exactly as before. A hidden federation member is left out.
	 */
	private frameAabb(): number[] {
		if (this.models.every((model) => model._visible !== false)) return this.viewer.scene.aabb;
		const ids = this.visibleObjectIds();
		return ids.length ? this.viewer.scene.getAABB(ids) : this.viewer.scene.aabb;
	}

	/** Scene-object ids of models the host has not switched off. */
	private visibleObjectIds(): string[] {
		const ids: string[] = [];
		for (const model of this.models) {
			if (model._visible === false) continue;
			for (const entity of model.entities) {
				if (this.viewer.scene.objects[entity._sceneId]) ids.push(entity._sceneId);
			}
		}
		return ids;
	}

	/** Eye direction and screen-up for a view looking straight down the given world axis. */
	private axisBasis(axis: number): {
		dir: [number, number, number];
		up: [number, number, number];
	} {
		const dir: [number, number, number] = [0, 0, 0];
		dir[axis] = 1;
		// Looking down the world up-axis leaves the usual up derivation undefined, so a plan takes the
		// sheet convention; an elevation keeps the world up.
		const base = axis === WORLD_UP_AXIS ? PLAN_SCREEN_UP : ([0, 1, 0] as [number, number, number]);
		let up: [number, number, number] = [base[0], base[1], base[2]];
		// Turning the picture clockwise turns the camera's up onto the negated right — the old top ends
		// up on the right. Exact for these axis-aligned bases, so repeated turns cannot drift.
		const forward: [number, number, number] = [-dir[0], -dir[1], -dir[2]];
		for (let turn = 0; turn < this.planTurns; turn++) {
			const right = cross3(forward, up);
			up = [-right[0], -right[1], -right[2]];
		}
		return { dir, up };
	}

	/**
	 * Turn the fixed view a quarter turn clockwise, keeping the target and the zoom — what is on screen
	 * stays there, rotated about the centre. Snaps rather than flies: eye and look do not move, so
	 * there is no travel to convey, and interpolating only the up vector reads as a wobble.
	 */
	rotateView(): void {
		if (!this.viewLocked || !this.models.length) return;
		this.planTurns = (this.planTurns + 1) % 4;
		const look = this.viewer.camera.look;
		this.moveCamera(this.axisPose([look[0], look[1], look[2]], this.cameraDistance()), false);
	}

	/** Camera pose looking at `target` from `dist` away along `dir`, with the given screen-up. */
	private poseFrom(target: number[], dir: number[], up: number[], dist: number): CameraPose {
		return {
			eye: [target[0] + dir[0] * dist, target[1] + dir[1] * dist, target[2] + dir[2] * dist],
			look: [target[0], target[1], target[2]],
			up: [up[0], up[1], up[2]]
		};
	}

	/** Face-on view of `look` down the lock axis, from `dist` away. */
	private axisPose(look: number[], dist: number): CameraPose {
		const { dir, up } = this.axisBasis(this.lockAxis());
		return this.poseFrom(look, dir, up, dist);
	}

	/**
	 * Shift the camera by a pointer delta in pixels, moving eye and look together so the view direction
	 * — and with it the 2D lock — is untouched. Ours rather than `CameraControl`'s: xeokit discards any
	 * pan step below a fixed 0.001 world units (`CameraUpdater`'s EPSILON), and since a step scales with
	 * the camera distance, at high magnification every step falls under it and panning simply stops.
	 * The threshold is absolute while zoom is relative to the model, so where that bites depends
	 * entirely on the size of the model's coordinates.
	 */
	private panByPixels(dx: number, dy: number): void {
		const perPixel = this.worldPerPixel();
		if (perPixel <= 0) return;
		const { right, up } = this.viewAxes();
		// Content follows the pointer, so the camera travels against it.
		const alongRight = -dx * perPixel;
		const alongUp = dy * perPixel;
		const shift = [
			right[0] * alongRight + up[0] * alongUp,
			right[1] * alongRight + up[1] * alongUp,
			right[2] * alongRight + up[2] * alongUp
		];
		const camera = this.viewer.camera;
		const eye = camera.eye;
		const look = [camera.look[0], camera.look[1], camera.look[2]];
		camera.eye = [eye[0] + shift[0], eye[1] + shift[1], eye[2] + shift[2]];
		camera.look = [look[0] + shift[0], look[1] + shift[1], look[2] + shift[2]];
	}

	/**
	 * Right-drag panning for the locked 2D view, replacing the one in `CameraControl` (see
	 * panByPixels). The mousedown is caught in the capture phase on `document` and stopped there:
	 * xeokit's own listener sits on the canvas and was registered first, so that is the only point at
	 * which it can be kept from arming its pan too. Only the right button is taken, and only while
	 * locked — hover, picking and the measurement tool keep seeing every event they need.
	 */
	private initPan(): void {
		const canvas = this.els.canvas;
		let panning = false;
		let leftDown = false;
		let lastX = 0;
		let lastY = 0;

		document.addEventListener(
			'mousedown',
			(e: MouseEvent) => {
				if (e.target !== canvas) return;
				// Tracked only to suppress the left-drag pan below; the button itself is left alone,
				// because `Input` builds its `mouseclicked` from this very mousedown and its mouseup
				// (Input.js), and swallowing it would take selection and note placement with it.
				if (e.button === 0) {
					leftDown = true;
					return;
				}
				if (!this.viewLocked || e.button !== SECONDARY_MOUSE_BUTTON) return;
				e.stopPropagation();
				panning = true;
				lastX = e.clientX;
				lastY = e.clientY;
			},
			true
		);

		// Plan view pans on any drag (`isPanning()` is `configs.planView || …`), so left-drag would pan
		// through CameraControl and hit the EPSILON floor that right-drag no longer does. Stopping the
		// move in the capture phase keeps it from reaching xeokit at all: its own mousemove listener
		// sits on `document` in the bubble phase, so this runs first. Pan is the right button, as the
		// on-screen hint says. Hover pauses for the duration of the drag, which is not a hover anyway.
		document.addEventListener(
			'mousemove',
			(e: MouseEvent) => {
				// A button released outside the iframe never reaches our mouseup, so trust the live
				// button state over the flag — otherwise the drag would carry on after the release.
				if ((e.buttons & MOUSE_LEFT) === 0) leftDown = false;
				if (leftDown && this.viewLocked) e.stopPropagation();
			},
			true
		);

		document.addEventListener('mousemove', (e: MouseEvent) => {
			if (!panning) return;
			if ((e.buttons & MOUSE_RIGHT) === 0) {
				panning = false;
				return;
			}
			this.panByPixels(e.clientX - lastX, e.clientY - lastY);
			lastX = e.clientX;
			lastY = e.clientY;
		});

		document.addEventListener('mouseup', (e: MouseEvent) => {
			if (e.button === 0) leftDown = false;
			panning = false;
		});

		// Right-drag would otherwise raise the browser menu when the button comes up.
		canvas.addEventListener('contextmenu', (e: MouseEvent) => {
			if (this.viewLocked || this.sceneElementActionsEnabled) e.preventDefault();
		});
	}

	/** Orthonormal screen axes of the current camera. `up` is re-derived, since `camera.up` need not be
	 * exactly perpendicular to the view direction. */
	private viewAxes(): { right: [number, number, number]; up: [number, number, number] } {
		const camera = this.viewer.camera;
		const eye = camera.eye;
		const look = camera.look;
		const forward = normalize3([look[0] - eye[0], look[1] - eye[1], look[2] - eye[2]]);
		const right = normalize3(cross3(forward, camera.up));
		return { right, up: cross3(right, forward) };
	}

	/**
	 * World units per pixel at the camera's target plane — the same in both axes, since aspect scales
	 * the visible width and the pixel width together. 0 when the canvas has no height yet.
	 */
	private worldPerPixel(): number {
		const height = this.els.canvas.clientHeight;
		if (height <= 0) return 0;
		const { tanHalfFov } = this.viewportFov();
		return (2 * this.cameraDistance() * tanHalfFov) / height;
	}

	/**
	 * Half-FOV tangent and aspect for the current canvas, mirroring how xeokit builds the projection
	 * (`Perspective._update` applies `fov` to the narrower axis by default).
	 */
	private viewportFov(): { tanHalfFov: number; aspect: number } {
		const canvas = this.els.canvas;
		const aspect = canvas.clientHeight > 0 ? canvas.clientWidth / canvas.clientHeight : 1;
		const perspective = this.viewer.camera.perspective;
		const axis = perspective.fovAxis;
		let fov = perspective.fov;
		if (axis === 'x' || (axis === 'min' && aspect < 1) || (axis === 'max' && aspect > 1)) {
			fov /= aspect;
		}
		return { tanHalfFov: Math.tan((Math.min(fov, 120) * Math.PI) / 360), aspect };
	}

	/**
	 * Size the clip planes for the camera's current distance. Runs on every camera move, because the
	 * frustum has to follow the zoom: planes fixed at the fit distance clip the model away once you
	 * dolly far enough either way — which is what xeokit's own defaults (near 0.1 / far 10000) do to
	 * any large model. `far` clears the whole model so it survives zooming out; `near` is additionally
	 * held below the camera distance, so zooming in can never clip the very thing being approached.
	 */
	private updateClipPlanes(): void {
		const dist = this.cameraDistance();
		if (dist <= 0) return;
		// Writing these rebuilds the projection matrix, so skip while the distance is materially
		// unchanged — orbiting and panning hold it constant, and only zooming moves it.
		if (this.clipDistance > 0 && dist > this.clipDistance * 0.9 && dist < this.clipDistance * 1.1) {
			return;
		}
		this.clipDistance = dist;
		const perspective = this.viewer.camera.perspective;
		const far = (dist + this.modelRadius) * 2;
		perspective.far = far;
		perspective.near = Math.min(far / DEPTH_RANGE, dist / 2);
	}

	/**
	 * Frame `aabb` for the current mode: face-on down the lock axis when locked, otherwise a 3/4 iso
	 * view with a properly orthonormalised up. The model is sized to span `FIT_SCREEN_FILL` of the
	 * viewport, measured from its extents projected onto the view plane against the canvas's real
	 * aspect. `animate` false cuts straight there, which is what a freshly loaded model wants — it has
	 * no previous view to keep continuity with, so a flight just reads as the picture lurching in.
	 */
	private flyToFit(aabb: number[], animate: boolean = true): void {
		const center = aabbCenter3(aabb) ?? [0, 0, 0];
		const ext = [aabb[3] - aabb[0], aabb[4] - aabb[1], aabb[5] - aabb[2]];

		let dir: [number, number, number];
		let up: [number, number, number];
		if (this.viewLocked) {
			({ dir, up } = this.axisBasis(this.lockAxis()));
		} else {
			// The world is always Y-up here: ZMAT maps Z-up source data into xeokit's Y-up world, so the
			// camera basis, iso direction and worldUp must all be Y-based (matching camera.worldUp, which
			// the orbit controller levels against — a mismatch made the roll snap on the first nudge).
			dir = ISO_DIR;
			// Orthonormal up: perpendicular to the view direction, aligned to the world up-axis.
			up = cross3(normalize3(cross3([-dir[0], -dir[1], -dir[2]], [0, 1, 0])), [
				-dir[0],
				-dir[1],
				-dir[2]
			]);
		}

		// How far back the eye must sit for the model's on-screen half-extents to fill the viewport.
		// Whichever of width/height is the binding constraint wins; depth pushes the eye clear of the
		// near face. Falls back to the bounding sphere for geometry with no measurable extent.
		const forward: [number, number, number] = [-dir[0], -dir[1], -dir[2]];
		const halfWidth = halfExtentAlong(ext, cross3(forward, up));
		const halfHeight = halfExtentAlong(ext, up);
		const halfDepth = halfExtentAlong(ext, forward);
		const { tanHalfFov, aspect } = this.viewportFov();
		const needed = Math.max(halfHeight / tanHalfFov, halfWidth / (tanHalfFov * aspect));
		const sphere = aabbSphere(aabb);
		const dist = (needed > 0 ? needed : sphere.radius) / FIT_SCREEN_FILL + halfDepth;

		// The clip planes are sized around this radius from here on; 0 makes the move below re-derive
		// them even when the camera happens to land at its previous distance.
		this.modelRadius = sphere.radius;
		this.clipDistance = 0;
		// The eye lands exactly `dist` from the target, so the baseline is known up front; set before
		// moving, so the magnification reported during the move is measured against it.
		this.setFitBaseline(dist);
		this.moveCamera(this.poseFrom(center, dir, up, dist), animate);
	}

	/**
	 * Move the camera to an explicit pose, flying or cutting. Always routed through `cameraFlight` —
	 * the same channel comment-restore uses, which keeps xeokit's camera controller in sync. Setting
	 * `camera.eye/look/up` directly, or flying to a boundary, leaves the controller out of sync, so the
	 * view is subtly off and snaps ("needs a nudge") on the first interaction.
	 */
	private moveCamera(pose: CameraPose, animate: boolean): void {
		if (animate) this.viewer.cameraFlight.flyTo({ ...pose, duration: FLIGHT_SECONDS });
		else this.viewer.cameraFlight.jumpTo(pose);
		this.maybeEmitZoom();
	}

	// ── Loading ─────────────────────────────────────────────────────────────────

	private async loadJson(bytes: ArrayBuffer, name: string, hostModelId?: string): Promise<void> {
		const data = JSON.parse(new TextDecoder().decode(bytes)) as ModelData;
		const uid = ++this.seq;
		const color = this.nextColor();
		const built = buildJsonModel(this.viewer.scene, data, uid, color);
		this.models.push({
			uid,
			hostModelId,
			source: data.source || name,
			sm: built.sm,
			entities: built.entities,
			triCount: built.triCount,
			color,
			transparencyPercent: 0,
			_srcKind: 'json'
		});
	}

	private async loadXkt(
		bytes: ArrayBuffer,
		name: string,
		options: {
			hostModelId?: string;
			globalizeObjectIds?: boolean;
			propertyIdentifierField?: string;
			initiallyHidden?: boolean;
			signal: AbortSignal;
		}
	): Promise<ModelRecord | null> {
		const uid = ++this.seq;
		const color = this.nextColor();
		// Federation ids also prefix the model's object ids (`modelId#objectId`).
		const modelId = options.hostModelId ?? 'm' + uid;
		const identifierField = options.propertyIdentifierField;
		const xktViewKind = await readXktViewKind(bytes);
		options.signal.throwIfAborted();
		let identifiersBySet: ReturnType<typeof readXktPropertyIdentifiers> | undefined;
		const captureIdentifiers = identifierField
			? (metadata: unknown): unknown => {
					identifiersBySet = readXktPropertyIdentifiers(metadata, identifierField);
					return metadata;
				}
			: undefined;
		const params: Parameters<XKTLoaderPlugin['load']>[0] = {
			id: modelId,
			xkt: bytes,
			edges: false,
			globalizeObjectIds: options.globalizeObjectIds === true,
			...(options.initiallyHidden ? { visible: false } : {}),
			...(xktViewKind === '2d' ? { dtxEnabled: false, saoEnabled: false } : {}),
			...(captureIdentifiers ? { loadIntoMetaScene: captureIdentifiers } : {})
		};

		const sm = await this.loadXktSceneModel(
			params,
			options.signal,
			options.initiallyHidden === true
		);
		if (options.signal.aborted) {
			sm.destroy();
			return null;
		}
		const entities = buildXktEntityList(
			this.viewer.metaScene,
			this.viewer.scene,
			sm.id,
			color,
			name,
			identifiersBySet
		);
		const model: ModelRecord = {
			uid,
			hostModelId: options.hostModelId,
			source: name,
			sm,
			xktViewKind,
			entities,
			triCount: sm.numTriangles || 0,
			color,
			transparencyPercent: 0,
			_visible: options.initiallyHidden ? false : undefined,
			_srcKind: 'xkt'
		};
		this.models.push(model);
		if (xktViewKind !== '2d') this.xktByModel.set(sm, bytes);
		return model;
	}

	private async getHorizontalBoundary(
		sceneId: string,
		face: SectionFace,
		signal: AbortSignal
	): Promise<SectionFace['boundary']> {
		const source = this.index.get(sceneId)?.m.sm;
		const object = source?.objects[sceneId];
		if (!source || !object) return undefined;
		const bounds = Array.from(object.aabb);
		const direct = findHorizontalFaceBoundary(
			object.getGeometryData(),
			face.position,
			face.normal,
			bounds
		);
		if (direct) return direct;

		// The DTX renderer cannot read its triangle positions through getGeometryData. Decode just
		// the selected object using temporary vertex buffers, without switching the scene's renderer
		// or keeping an uncompressed geometry copy for every loaded model.
		const bytes = this.xktByModel.get(source);
		if (!bytes) return undefined;
		const tempId = `section-face:${++this.seq}`;
		const originalId = object.originalSystemId;
		const tempObjectId = `${tempId}#${originalId}`;
		const params = {
			id: tempId,
			xkt: bytes,
			visible: false,
			pickable: false,
			collidable: false,
			edges: false,
			dtxEnabled: false,
			globalizeObjectIds: true,
			includeIds: [originalId, tempObjectId],
			excludeUnclassifiedObjects: true,
			matrix: Array.from(source.matrix),
			loadIntoMetaScene: () => ({ metaObjects: [{ id: originalId, type: 'DEFAULT' }] })
		};
		const temporary = await this.loadXktSceneModel(params, signal, true);
		try {
			signal.throwIfAborted();
			const mesh = temporary.objects[tempObjectId];
			if (!mesh || this.index.get(sceneId)?.m.sm !== source || !object.visible) return undefined;
			return findHorizontalFaceBoundary(mesh.getGeometryData(), face.position, face.normal, bounds);
		} finally {
			temporary.destroy();
		}
	}

	private async loadHiddenSupplementalXkt(
		bytes: ArrayBuffer,
		signal: AbortSignal
	): Promise<SceneModel> {
		if (bytes.byteLength < 2 * Uint32Array.BYTES_PER_ELEMENT) {
			throw new Error('Invalid supplemental XKT header.');
		}
		const viewKind = await readXktViewKind(bytes);
		signal.throwIfAborted();
		if (viewKind === '2d') throw new Error(SUPPLEMENTAL_3D_REQUIRED);
		// Configure the flags before parsing starts: picks and scene framing never see partial geometry.
		const params = {
			id: `supplemental:${++this.seq}`,
			xkt: bytes,
			edges: false,
			globalizeObjectIds: true,
			loadIntoMetaScene: false,
			visible: false,
			pickable: false,
			collidable: false
		};
		const model = await this.loadXktSceneModel(params, signal);
		if (!signal.aborted) {
			// The SDK keeps the embedded metadata on a model even when MetaScene registration is off.
			const embedded: SceneModel & { metadata?: unknown } = model;
			const kind: XktViewKind | undefined = viewKind ?? readEmbeddedXktViewKind(embedded.metadata);
			// Classify unmarked geometry the same way as the opened model.
			if (kind === '2d' || (kind === undefined && detectFlatAxis(model.aabb) >= 0)) {
				model.destroy();
				throw new Error(SUPPLEMENTAL_3D_REQUIRED);
			}
			delete embedded.metadata;
			model.matrix = this.zUp ? ZMAT : YMAT;
		}
		return model;
	}

	private loadXktSceneModel(
		params: Parameters<XKTLoaderPlugin['load']>[0],
		signal?: AbortSignal,
		indexed: boolean = false
	): Promise<SceneModel> {
		return new Promise((resolve, reject) => {
			signal?.throwIfAborted();
			const { model: sm, decoded } = indexed
				? loadIndexedXkt(this.xktLoader, params)
				: { model: this.xktLoader.load(params), decoded: undefined };
			let settled: boolean = false;
			const fail = (error: unknown): void => {
				if (settled) return;
				settled = true;
				signal?.removeEventListener('abort', onAbort);
				sm.destroy();
				reject(error);
			};
			const onAbort = (): void => fail(signal?.reason);
			const finish = (): void => {
				if (settled) return;
				settled = true;
				signal?.removeEventListener('abort', onAbort);
				resolve(sm);
			};
			signal?.addEventListener('abort', onAbort, { once: true });
			sm.once('loaded', () => {
				if (decoded) void decoded.then(finish, fail);
				else finish();
			});
			sm.once('error', (msg: string) => fail(new Error(msg)));
			void decoded?.catch(fail);
		});
	}

	private nextColor(): number[] {
		return FILE_COLORS[this.models.length % FILE_COLORS.length];
	}

	// ── Indexing ────────────────────────────────────────────────────────────────

	private reindex(): void {
		this.index = new Map();
		this.elemToScene = new Map();
		for (const m of this.models) {
			for (const e of m.entities) {
				this.index.set(e._sceneId, { e, m });
				this.elemToScene.set(e.id, e._sceneId);
			}
		}
	}

	private elementDescriptors(
		includeElementProperties: boolean,
		models: readonly ModelRecord[] = this.models
	): ElementDescriptor[] {
		const out: ElementDescriptor[] = [];
		for (const m of models)
			for (const e of m.entities)
				out.push({
					id: e.id,
					label: e.label,
					parentId: e.parentId,
					hasGeometry: e.hasGeometry,
					type: e.type,
					...(m.hostModelId ? { modelId: m.hostModelId } : {}),
					...(includeElementProperties && e.properties ? { properties: e.properties } : {})
				});
		return out;
	}

	private removeModel(uid: number): void {
		const i = this.models.findIndex((m) => m.uid === uid);
		if (i < 0) return;
		const m = this.models[i];
		if (this.selectedId && this.index.get(this.selectedId)?.m === m) this.select(null);
		m.sm.destroy();
		this.models.splice(i, 1);
		this.updateSceneSao();
		this.reindex();
		this.refreshGroundGrid();
	}

	/**
	 * Show or hide federation models by the id the host loaded them with. A selection or measurement
	 * that lived in a model just hidden is dropped — it would otherwise point at invisible geometry.
	 */
	setModelVisibility(modelIds: string[], visible: boolean): void {
		for (const id of modelIds) this.supplementalModels.setVisible(id, visible);
		const targets = new Set(modelIds);
		for (const model of this.models) {
			if (!model.hostModelId || !targets.has(model.hostModelId)) continue;
			model._visible = visible;
			this.applyModelPresentation(model);
		}
		if (!visible && this.selectedId) {
			const hit = this.index.get(this.selectedId);
			if (hit && hit.m._visible === false) {
				this.select(null);
				this.measure.clear();
			}
		}
		this.sectionTool.presentationChanged();
		this.refreshGroundGrid();
	}

	/** Update the stored slider value for one federation model without changing its toggle. */
	setModelTransparency(modelId: string, transparencyPercent: number): void {
		const next = normalizeTransparency(transparencyPercent);
		const supplementalVisibilityChanged = this.supplementalModels.setOpacity(
			modelId,
			1 - next / MAX_TRANSPARENCY_PERCENT
		);
		const primaryVisibilityChanged = this.setPrimaryModelTransparency(modelId, next);
		if (primaryVisibilityChanged || supplementalVisibilityChanged)
			this.sectionTool.presentationChanged();
	}

	/** Apply a base model's slider to its indexed objects and report a change at the hidden endpoint. */
	private setPrimaryModelTransparency(modelId: string, transparencyPercent: number): boolean {
		const model = this.models.find((entry) => entry.hostModelId === modelId);
		if (!model || model.transparencyPercent === transparencyPercent) return false;

		const wasFullyTransparent = model.transparencyPercent === MAX_TRANSPARENCY_PERCENT;
		const isFullyTransparent = transparencyPercent === MAX_TRANSPARENCY_PERCENT;
		model.transparencyPercent = transparencyPercent;
		this.applyModelPresentation(model);
		if (isFullyTransparent && this.selectedId && this.index.get(this.selectedId)?.m === model) {
			this.select(null);
			this.measure.clear();
		}
		return wasFullyTransparent !== isFullyTransparent;
	}

	/** Replace the category snapshot, updating just the objects whose category state changed. */
	setCategoryPresentation(categories: readonly ViewerCategoryPresentation[]): void {
		const previous = this.categoryPresentation;
		const next = new Map<string, CategoryPresentation>();
		for (const category of categories) {
			const transparencyPercent = normalizeTransparency(category.transparencyPercent);
			if (category.enabled && transparencyPercent === 0) continue;
			for (const sceneId of this.resolveSceneObjects(category.elementIds)) {
				const existing = next.get(sceneId);
				next.set(sceneId, {
					enabled: category.enabled && (existing?.enabled ?? true),
					transparencyPercent: Math.max(transparencyPercent, existing?.transparencyPercent ?? 0)
				});
			}
		}
		this.categoryPresentation = next;
		let boundsChanged = false;
		for (const sceneId of new Set([...previous.keys(), ...next.keys()])) {
			const before = previous.get(sceneId);
			const after = next.get(sceneId);
			if (
				before?.enabled === after?.enabled &&
				before?.transparencyPercent === after?.transparencyPercent
			) {
				continue;
			}
			if (this.refreshObjectPresentation(sceneId)) boundsChanged = true;
		}
		if (boundsChanged) this.sectionTool.presentationChanged();
	}

	/** Apply a fresh snapshot of individual hides without changing selection, camera, or notes. */
	setHiddenElements(elementIds: string[]): void {
		this.elementMenu.setHasHiddenElements(elementIds.length > 0);
		const previous = this.hiddenSceneIds;
		this.hiddenSceneIds = new Set(this.resolveSceneObjects(elementIds));
		for (const sceneId of new Set([...previous, ...this.hiddenSceneIds])) {
			if (previous.has(sceneId) === this.hiddenSceneIds.has(sceneId)) continue;
			this.refreshObjectPresentation(sceneId);
		}
		this.sectionTool.presentationChanged();
	}

	private refreshObjectPresentation(sceneId: string): boolean {
		const model =
			this.index.get(sceneId)?.m ?? this.models.find((entry) => entry.sm.objects[sceneId]);
		const object = model?.sm.objects[sceneId];
		if (!model || !object) return false;
		const wasVisible = object.visible;
		this.applyObjectPresentation(model, object);
		return object.clippable && wasVisible !== object.visible;
	}

	private applyModelPresentation(model: ModelRecord): void {
		for (const object of Object.values(model.sm.objects)) {
			this.applyObjectPresentation(model, object);
		}
	}

	private applyObjectPresentation(model: ModelRecord, object: SceneModelEntity): void {
		const sceneId = object.id;
		const category = this.categoryPresentation.get(sceneId);
		const transparencyPercent = Math.max(
			model.transparencyPercent,
			category?.transparencyPercent ?? 0
		);
		// Both xeokit's render and pick passes honor visible. The 2D fallback checks it too.
		object.visible =
			model._visible !== false &&
			category?.enabled !== false &&
			!this.hiddenSceneIds.has(sceneId) &&
			transparencyPercent < MAX_TRANSPARENCY_PERCENT;
		// Visibility handles the 100% endpoint without a simultaneous zero-alpha write to xeokit.
		if (transparencyPercent === MAX_TRANSPARENCY_PERCENT) return;

		const opacity = this.isolating
			? 1
			: (MAX_TRANSPARENCY_PERCENT - transparencyPercent) / MAX_TRANSPARENCY_PERCENT;
		const noteOpacity =
			model.hostModelId && this.isNoteTool(this.tool)
				? Math.min(opacity, NOTE_CONTEXT_OPACITY)
				: opacity;
		if (applyNativeOpacityFactor(object, noteOpacity)) this.viewer.scene.glRedraw();
	}

	// ── Selection & picking ──────────────────────────────────────────────────────

	/** Track secondary-button movement without consuming the events the camera uses for panning. */
	private initSceneElementMenu(): void {
		const canvas: HTMLCanvasElement = this.els.canvas;
		let press: { x: number; y: number } | null = null;
		let primaryCanvasPress: boolean = false;
		const cancel = (): void => {
			press = null;
			primaryCanvasPress = false;
		};
		const stayedWithinClickTolerance = (
			event: MouseEvent,
			start: { x: number; y: number }
		): boolean =>
			Math.abs(event.clientX - start.x) + Math.abs(event.clientY - start.y) <=
			RIGHT_CLICK_TOLERANCE_PX;

		window.addEventListener(
			'mousedown',
			(event: MouseEvent) => {
				cancel();
				primaryCanvasPress = event.target === canvas && event.button === PRIMARY_MOUSE_BUTTON;
				if (event.target !== canvas) return;
				this.elementMenu.close();
				if (
					!this.isNoteTool(this.tool) &&
					(!this.sceneElementActionsEnabled || this.tool !== 'select')
				)
					return;
				if (event.buttons !== MOUSE_RIGHT) return;
				press = { x: event.clientX, y: event.clientY };
			},
			true
		);
		window.addEventListener(
			'mousemove',
			(event: MouseEvent) => {
				if (press && (event.buttons !== MOUSE_RIGHT || !stayedWithinClickTolerance(event, press))) {
					cancel();
				}
			},
			true
		);
		// Window capture runs before xeokit's document capture, which emits mouseclicked without
		// specifying the button. Right release must not select an object or place a note as well.
		window.addEventListener(
			'mouseup',
			(event: MouseEvent) => {
				this.mouseUpButton = event.button;
				// The SDK's document mouseup can use a prior canvas press. A face pick needs both
				// ends of the current primary gesture on this canvas.
				this.primaryCanvasRelease =
					primaryCanvasPress && event.target === canvas && event.button === PRIMARY_MOUSE_BUTTON;
				const start = press;
				cancel();
				if (!start || event.button !== SECONDARY_MOUSE_BUTTON || event.target !== canvas) return;
				if (!stayedWithinClickTolerance(event, start)) return;
				if (this.isNoteTool(this.tool)) this.cancelNotePlacement();
				else if (this.sceneElementActionsEnabled && this.tool === 'select') {
					this.openSceneElementMenu(event);
				}
			},
			true
		);
		window.addEventListener('blur', cancel);
		document.documentElement.addEventListener('mouseleave', cancel);
	}

	/** Look up the hit for element actions. Scene-wide actions are also available on a miss. */
	private openSceneElementMenu(event: MouseEvent): void {
		const rect: DOMRect = this.els.canvas.getBoundingClientRect();
		const coords: number[] = [event.clientX - rect.left, event.clientY - rect.top];
		const hit = this.viewer.scene.pick({ canvasPos: coords });
		const sceneId: string | null = hit?.entity
			? String(hit.entity.id)
			: this.viewLocked
				? this.pick2D(coords).sceneId
				: null;
		const entry = sceneId === null ? undefined : this.index.get(sceneId);
		const element: EntityRecord | null =
			entry?.m._srcKind === 'xkt' && entry.e.hasGeometry ? entry.e : null;
		this.elementMenu.open(
			element,
			event.clientX,
			event.clientY,
			sceneId !== null && this.canAnchorNote(sceneId)
		);
		if (this.els.elementMenu.matches(':popover-open'))
			this.hover.setMenuPreview(element?._sceneId ?? null);
	}

	private initPicking(): void {
		this.viewer.scene.input.on('mouseclicked', (coords: number[]) => {
			if (this.mouseUpButton === SECONDARY_MOUSE_BUTTON) return;
			if (this.sectionTool.pickingFace) {
				if (this.primaryCanvasRelease) this.sectionTool.pickFace(coords);
				return;
			}
			// An armed note tool takes the click outright: it anchors a note rather than changing the
			// selection, so the host's create dialog opens against exactly what the user aimed at.
			if (this.isNoteTool(this.tool)) {
				if (this.primaryCanvasRelease) this.placeNote(coords, this.tool === 'notePoint');
				return;
			}
			// While measuring, a click places a measurement point — it must not also select whatever is
			// under it (which would highlight the element and open its detail in the host).
			if (this.tool === 'measure') return;
			const hit = this.viewer.scene.pick({ canvasPos: coords });
			if (hit?.entity) {
				this.select(String(hit.entity.id), hit.worldPos);
				return;
			}
			// Only the locked view falls back: in 3D a miss really is empty space, and deselects.
			const fallback = this.viewLocked ? this.pick2D(coords) : null;
			this.select(fallback?.sceneId ?? null, fallback?.worldPos);
		});
	}

	/**
	 * Anchor a note to the clicked element, or to the exact point where the click met its surface.
	 * A click that misses geometry reports nothing, so the tool stays armed and the user just clicks
	 * again rather than having the mode silently fall away under them.
	 */
	private placeNote(coords: number[], wantPoint: boolean): void {
		if (wantPoint) this.sectionTool.pauseForNote();
		// `pickSurface` is what makes xeokit compute the ray/triangle intersection; without it the pick
		// result carries no worldPos at all and the anchor would silently collapse to the AABB centre.
		const hit = this.viewer.scene.pick({ canvasPos: coords, pickSurface: wantPoint });
		let sceneId: string | null = hit?.entity ? String(hit.entity.id) : null;
		let worldPos: number[] | undefined = (wantPoint ? hit?.worldPos : undefined) ?? undefined;
		// A drawing's lines are invisible to scene.pick, so the locked view resolves the click itself.
		if (this.viewLocked && (!sceneId || (wantPoint && !worldPos))) {
			const fallback = this.pick2D(coords);
			sceneId ??= fallback.sceneId;
			worldPos ??= fallback.worldPos;
		}
		// A point anchor needs only the point, and renders as a bare spatial marker when the click
		// landed on nothing in particular. An element anchor has nothing to attach to without one.
		if (wantPoint ? !worldPos : !sceneId) return;
		if (sceneId && !this.canAnchorNote(sceneId)) return;
		const e = sceneId ? this.index.get(sceneId)?.e : undefined;
		this.cb.onNotePlaced(
			wantPoint ? 'point' : 'element',
			e?.id ?? null,
			e?.label,
			// Canonical space, so a pin survives an up-axis switch exactly like a saved camera does.
			worldPos ? toCanonicalVec(worldPos, this.zUp) : undefined,
			this.cameraState()
		);
		this.setTool('select');
		// Which element a clicked surface belongs to is not obvious — a wall, its cladding and the
		// room all sit under the same pixel — so highlight what we understood before the host opens
		// its create dialog. A point anchor is exactly where the user clicked and needs no such
		// confirmation. Emitted after onNotePlaced so the host can suppress the selection echo.
		if (!wantPoint) {
			this.select(sceneId);
			// select() already highlights this same entity via `.highlighted` — drop the hover overlay
			// so the two don't visually stack on top of each other.
			this.hover.clear();
		}
	}

	/** A document thread can only persist an anchor from the opened file. */
	private canAnchorNote(sceneId: string): boolean {
		return !this.documentFederationReady || this.index.get(sceneId)?.m.hostModelId === undefined;
	}

	private select(sceneId: string | null, worldPos?: number[], memberSceneIds?: string[]): void {
		if (sceneId && this.supplementalModels.hasObject(this.viewer.scene.objects[sceneId])) return;
		// Clear the previous highlight set (a single object, or a whole subtree for a group).
		for (const id of this.highlightedSceneIds) {
			const prev = this.viewer.scene.objects[id];
			if (prev) prev.highlighted = false;
		}
		this.highlightedSceneIds = [];
		this.selectedId = sceneId;
		if (!sceneId) {
			this.cb.onElementSelected(null);
			return;
		}
		// A group selection highlights its members; a leaf highlights just itself.
		const targets =
			memberSceneIds && memberSceneIds.length
				? memberSceneIds
				: this.viewer.scene.objects[sceneId]
					? [sceneId]
					: [];
		for (const id of targets) {
			const o = this.viewer.scene.objects[id];
			if (o) o.highlighted = true;
		}
		this.highlightedSceneIds = targets;

		const hit = this.index.get(sceneId);
		const e = hit?.e;
		// Marker selection is not derived from the element — the host pushes it with setSelectedMarker.
		// World anchor: the pick point when picking a leaf, else the centre of the highlighted bounds.
		const wp =
			worldPos ??
			aabbCenter3(combineAabbs(targets.map((id) => this.viewer.scene.objects[id]))) ??
			undefined;
		this.cb.onElementSelected(
			e?.id ?? sceneId,
			e?.label,
			// Anchor in canonical space, so the comment dot stays put across axis switches.
			wp ? toCanonicalVec(wp, this.zUp) : undefined,
			this.cameraState(),
			readInstanceGuid(e?.properties)
		);
	}

	private flyToScene(sceneId: string): void {
		const obj = this.viewer.scene.objects[sceneId];
		if (obj) this.viewer.cameraFlight.flyTo(obj);
	}

	// ── Camera ───────────────────────────────────────────────────────────────────

	private cameraState(): CameraState {
		// Report in canonical (axis-invariant) space so saved views survive an up-axis switch.
		const c = this.viewer.camera;
		return {
			eye: toCanonicalVec(c.eye, this.zUp),
			look: toCanonicalVec(c.look, this.zUp),
			up: toCanonicalVec(c.up, this.zUp)
		};
	}

	private initCameraEvents(): void {
		this.viewer.camera.on('viewMatrix', () => {
			// Keep the frustum around the camera wherever the zoom takes it.
			this.updateClipPlanes();
			// Report magnification changes immediately (deduped), so fly-to / restore update the toolbar.
			this.maybeEmitZoom();
			const now = performance.now();
			const elapsed = now - this.cameraThrottle;
			if (elapsed >= 120) {
				this.cameraThrottle = now;
				this.cb.onCameraChanged(this.cameraState());
				return;
			}
			// Trailing edge: make sure the final resting position is delivered even when the last move
			// lands inside the throttle window — otherwise a saved-view/camera capture can be slightly off.
			if (this.cameraTrailTimer !== null) clearTimeout(this.cameraTrailTimer);
			this.cameraTrailTimer = setTimeout(() => {
				this.cameraTrailTimer = null;
				this.cameraThrottle = performance.now();
				this.cb.onCameraChanged(this.cameraState());
			}, 120 - elapsed);
		});
	}

	private initCanvas(): void {
		const canvas = this.els.canvas;
		const resize = () => {
			const dpr = window.devicePixelRatio || 1;
			canvas.width = Math.round(canvas.clientWidth * dpr);
			canvas.height = Math.round(canvas.clientHeight * dpr);
			this.viewer.scene.glRedraw();
		};
		new ResizeObserver(resize).observe(canvas);
		window.addEventListener('resize', resize);
		resize();

		canvas.addEventListener(
			'wheel',
			(e) => {
				// Also swallows the browser's own Ctrl+wheel page zoom, which would otherwise fight the
				// fine-zoom gesture below.
				e.preventDefault();
				if (e.deltaY === 0) return;
				// One step per notch, matching the toolbar buttons (scroll up = zoom in); Ctrl = fine step.
				// Anchored under the pointer, so magnifying moves towards what is being pointed at.
				const rect = canvas.getBoundingClientRect();
				this.zoomStep(e.deltaY < 0 ? 'in' : 'out', e.ctrlKey, [
					e.clientX - rect.left,
					e.clientY - rect.top
				]);
			},
			{ passive: false }
		);
	}

	// ── 2D fallback pick ─────────────────────────────────────────────────────────

	/**
	 * Element and world point under a canvas position, for drawings xeokit cannot pick. Its VBO layers
	 * give line primitives neither a pick colour nor readable geometry (the `primitive !== "lines"`
	 * gates in VBOLayer), so `scene.pick` never reports a hit on one — and a 2D drawing is all lines.
	 *
	 * The point is exact: under the 2D lock the camera's target plane *is* the drawing's plane, so the
	 * click unprojects straight onto it. The element is a best effort — without the geometry, the
	 * closest we get is the bounding box the point landed in.
	 */
	private pick2D(coords: number[]): {
		sceneId: string | null;
		worldPos: [number, number, number] | undefined;
	} {
		const worldPos = this.pointerTarget(coords);
		const line = this.pick2DLine(coords, PICK_2D_TOLERANCE_PX);
		return { sceneId: line ?? (worldPos ? this.pickAabbAt(worldPos) : null), worldPos };
	}

	/**
	 * Smallest visible entity whose world AABB contains `worldPos`, padded by the click tolerance.
	 * Smallest wins so a part nested inside a larger assembly stays reachable — a click inside both
	 * would otherwise always land on the outer one.
	 */
	private pickAabbAt(worldPos: number[]): string | null {
		const pad = this.worldPerPixel() * PICK_2D_TOLERANCE_PX;
		let best: string | null = null;
		let bestSize = Infinity;
		for (const m of this.models) {
			if (m._visible === false) continue;
			for (const e of m.entities) {
				if (!e.hasGeometry) continue;
				const o = this.viewer.scene.objects[e._sceneId];
				const a = o?.aabb;
				if (!o?.visible || !o.pickable || !a) continue;
				let inside = true;
				for (let axis = 0; axis < 3; axis++) {
					if (worldPos[axis] < a[axis] - pad || worldPos[axis] > a[axis + 3] + pad) {
						inside = false;
						break;
					}
				}
				if (!inside) continue;
				// Summed extents rather than volume: a drawing's boxes are flat, so every volume is 0.
				const size = a[3] - a[0] + (a[4] - a[1]) + (a[5] - a[2]);
				if (size < bestSize) {
					bestSize = size;
					best = e._sceneId;
				}
			}
		}
		return best;
	}

	/** Nearest line segment within `tol` pixels. Needs `pickLines`, which no loader fills in yet. */
	private pick2DLine(coords: number[], tol: number): string | null {
		const canvas = this.els.canvas;
		const W = canvas.clientWidth,
			H = canvas.clientHeight;
		const view = this.viewer.camera.viewMatrix,
			proj = this.viewer.camera.projMatrix;
		let best: string | null = null;
		let bestD = tol;
		for (const m of this.models) {
			if (m._visible === false || !m.pickLines) continue;
			for (const pl of m.pickLines) {
				const object = this.viewer.scene.objects[pl.sceneId];
				if (!object?.visible || !object.pickable) continue;
				const { wp, idx } = pl;
				for (let k = 0; k + 1 < idx.length; k += 2) {
					const a = idx[k] * 3,
						b = idx[k + 1] * 3;
					const A = worldToCanvas([wp[a], wp[a + 1], wp[a + 2]], view, proj, W, H);
					const B = worldToCanvas([wp[b], wp[b + 1], wp[b + 2]], view, proj, W, H);
					if (!A || !B) continue;
					const d = distToSeg(coords[0], coords[1], A[0], A[1], B[0], B[1]);
					if (d < bestD) {
						bestD = d;
						best = pl.sceneId;
					}
				}
			}
		}
		return best;
	}
}

// ── module-local helpers ───────────────────────────────────────────────────────

/**
 * Whether a mode presents the model as Z-up. Only the explicit Z-up orbit does: the XKT we are given
 * is already Y-up, and `2d` is anchored to that same orientation (see setViewMode).
 */
function isZUpMode(mode: ViewMode): boolean {
	return mode === '3d-z-up';
}

function normalizeTransparency(percent: number): number {
	return Number.isFinite(percent) ? Math.min(MAX_TRANSPARENCY_PERCENT, Math.max(0, percent)) : 0;
}

/**
 * The host looks the selected element up by this metadata property in its own records.
 * Matched case-insensitively because the model author supplies the key.
 */
function readInstanceGuid(properties?: readonly ElementProperty[]): string | undefined {
	const key = INSTANCE_GUID_PROPERTY.toLowerCase();
	let value: unknown;
	for (const property of properties ?? []) {
		if (property.name.toLowerCase() === key) value = property.value;
	}
	return String(value ?? '').trim() || undefined;
}

function aabbCenter(obj: { aabb?: number[] } | null | undefined): [number, number, number] | null {
	if (!obj?.aabb) return null;
	const a = obj.aabb;
	return [(a[0] + a[3]) / 2, (a[1] + a[4]) / 2, (a[2] + a[5]) / 2];
}

/** Union of the AABBs of the given scene objects, as `[xmin,ymin,zmin,xmax,ymax,zmax]`. */
function combineAabbs(objs: ({ aabb?: number[] } | null | undefined)[]): number[] | null {
	let out: number[] | null = null;
	for (const o of objs) {
		const a = o?.aabb;
		if (!a) continue;
		if (!out) {
			out = [a[0], a[1], a[2], a[3], a[4], a[5]];
		} else {
			out[0] = Math.min(out[0], a[0]);
			out[1] = Math.min(out[1], a[1]);
			out[2] = Math.min(out[2], a[2]);
			out[3] = Math.max(out[3], a[3]);
			out[4] = Math.max(out[4], a[4]);
			out[5] = Math.max(out[5], a[5]);
		}
	}
	return out;
}

function aabbCenter3(aabb: number[] | null): [number, number, number] | null {
	if (!aabb) return null;
	return [(aabb[0] + aabb[3]) / 2, (aabb[1] + aabb[4]) / 2, (aabb[2] + aabb[5]) / 2];
}

/**
 * Half-extent of a box (given as full extents per world axis) projected onto a unit vector — the
 * standard AABB support function, equivalent to taking the widest of the eight corners.
 */
function halfExtentAlong(ext: number[], v: number[]): number {
	return 0.5 * (Math.abs(ext[0] * v[0]) + Math.abs(ext[1] * v[1]) + Math.abs(ext[2] * v[2]));
}

/** Distance between two points. */
function dist3(a: number[], b: number[]): number {
	return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function cross3(a: number[], b: number[]): [number, number, number] {
	return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function normalize3(v: number[]): [number, number, number] {
	const len = Math.hypot(v[0], v[1], v[2]) || 1;
	return [v[0] / len, v[1] / len, v[2] / len];
}

/** Find the camera axis for a thin model when the orientation is unknown. */
function detectFlatAxis(aabb: number[]): number {
	const ext = [aabb[3] - aabb[0], aabb[4] - aabb[1], aabb[5] - aabb[2]];
	const span = Math.max(ext[0], ext[1], ext[2]);
	if (!(span > 0)) return -1;
	let thin = 0;
	for (let i = 1; i < ext.length; i++) if (ext[i] < ext[thin]) thin = i;
	return ext[thin] <= FLAT_AXIS_RATIO * span ? thin : -1;
}

/** Bounding sphere (centre + radius) of an AABB `[xMin,yMin,zMin, xMax,yMax,zMax]`. */
function aabbSphere(aabb: number[]): { center: [number, number, number]; radius: number } {
	return {
		center: [(aabb[0] + aabb[3]) / 2, (aabb[1] + aabb[4]) / 2, (aabb[2] + aabb[5]) / 2],
		radius:
			Math.hypot((aabb[3] - aabb[0]) / 2, (aabb[4] - aabb[1]) / 2, (aabb[5] - aabb[2]) / 2) || 1
	};
}

// Canonical ↔ world conversion for the up-axis. Comment anchors and cameras are stored by the host
// in canonical (model-local, Y-up) space so they stay valid across axis switches; the viewer rotates
// them to/from the current world space here. ZMAT rotates canonical→world as (x,y,z)→(x,z,-y); Y-up
// is the identity, so both are a no-op then. Pure permutation — points and directions transform alike.
function toWorldVec(v: number[], zUp: boolean): [number, number, number] {
	return zUp ? [v[0], v[2], -v[1]] : [v[0], v[1], v[2]];
}

function toCanonicalVec(v: number[], zUp: boolean): [number, number, number] {
	return zUp ? [v[0], -v[2], v[1]] : [v[0], v[1], v[2]];
}

function worldToCanvas(
	p: number[],
	view: number[],
	proj: number[],
	W: number,
	H: number
): [number, number] | null {
	const ex = view[0] * p[0] + view[4] * p[1] + view[8] * p[2] + view[12];
	const ey = view[1] * p[0] + view[5] * p[1] + view[9] * p[2] + view[13];
	const ez = view[2] * p[0] + view[6] * p[1] + view[10] * p[2] + view[14];
	const ew = view[3] * p[0] + view[7] * p[1] + view[11] * p[2] + view[15];
	const cx = proj[0] * ex + proj[4] * ey + proj[8] * ez + proj[12] * ew;
	const cy = proj[1] * ex + proj[5] * ey + proj[9] * ez + proj[13] * ew;
	const cw = proj[3] * ex + proj[7] * ey + proj[11] * ez + proj[15] * ew;
	if (cw <= 1e-6) return null;
	return [((cx / cw) * 0.5 + 0.5) * W, (1 - ((cy / cw) * 0.5 + 0.5)) * H];
}

function distToSeg(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
	const dx = bx - ax,
		dy = by - ay;
	const len2 = dx * dx + dy * dy;
	const t = len2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
	return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
