// SPDX-License-Identifier: AGPL-3.0-only OR MIT
// Copyright (c) 2026 bimini-dev
//
// This file is dual-licensed by its copyright holder. Unlike the rest of this AGPL-3.0 application,
// the boundary contract may also be used under the MIT license (see LICENSE-MIT), so that a host
// application can implement the protocol without taking on AGPL obligations.

/**
 * postMessage boundary contract between a host application and this xeokit viewer (iframe).
 *
 * This file is the authoritative definition of the protocol. It is deliberately not distributed as a
 * shared package — a host implements the contract independently, so no code crosses the licensing
 * boundary in either direction.
 *
 * Every message carries `channel: 'xeokit-viewer'` and `protocolVersion` so both sides can reject
 * foreign / mismatched messages. Origins are validated separately by the transport (see bridge.ts).
 */

// ─── Protocol contract ───

export const PROTOCOL_CHANNEL = 'xeokit-viewer' as const;
/**
 * Incremented only when a change below breaks compatibility between host and viewer — `isEnvelope`
 * rejects a mismatched version outright, so a bump means both sides must ship together. Additive
 * messages and optional fields do not qualify. The viewer can advertise optional capabilities in
 * its ready message; the package version never crosses the boundary.
 *
 * The package version is independent, and follows ordinary semver over user-visible change. The two
 * answer different questions — whether these two can talk, versus what is in this build. Neither
 * identifies a build exactly; the commit stamped into the about dialog does.
 */
export const PROTOCOL_VERSION = 3 as const;

/** Supported model container formats the viewer can decode from raw bytes. */
export type ModelFormat = 'xkt' | 'json';

/** Camera pose, xeokit world coordinates. */
export interface CameraState {
	eye: [number, number, number];
	look: [number, number, number];
	up: [number, number, number];
}

/** A comment marker the host asks the viewer to render. */
export interface CommentMarker {
	/**
	 * Stable identity of this marker, echoed back on click. Defaults to `elementId` when omitted.
	 * Supply it whenever several markers can share one element, or when there is no element at all.
	 */
	id?: string;
	/**
	 * Stable element id (xeokit object / IFC GUID) the marker is pinned to. Omit for a marker
	 * anchored purely in space, which requires `anchor`.
	 */
	elementId?: string;
	/** Optional explicit world anchor; when omitted the viewer uses the element's AABB centre. */
	anchor?: [number, number, number];
}

/** An exported property with its display name and an optional host-requested identifier. */
export interface ElementProperty {
	name: string;
	value: unknown;
	identifier?: string;
}

/** Minimal element descriptor surfaced back to the host after a model loads. */
export interface ElementDescriptor {
	id: string;
	label: string;
	/** Parent element id in the model's structure hierarchy; absent for root nodes. */
	parentId?: string;
	/** Whether this node has its own geometry (a leaf) vs. a pure structural group. */
	hasGeometry?: boolean;
	/** The element's type (often an IFC product type, e.g. `IfcFooting`); absent when unknown. */
	type?: string;
	/**
	 * Host identity of the model this element belongs to. Present only when the scene was loaded as a
	 * federation (`loadFederation`); a single `loadModel` leaves it unset.
	 */
	modelId?: string;
	/** Properties in export order, including entries with duplicate names or codes. */
	properties?: readonly ElementProperty[];
}

// ── Host → Viewer ────────────────────────────────────────────────────────────

export interface InitMessage {
	type: 'init';
	/** Feature flags reserved for future use. */
	readonly?: boolean;
	/** The host handles hide and isolate actions from the XKT scene menu. */
	sceneElementActions?: boolean;
	/** With sceneElementActions enabled, the host also handles scene-wide reset actions. */
	sceneResetActions?: boolean;
}

export interface LoadModelMessage {
	type: 'loadModel';
	format: ModelFormat;
	name: string;
	/** Include element metadata in the modelLoaded response. */
	includeElementProperties?: boolean;
	/** Optional custom XKT property field to expose as each property's identifier. */
	propertyIdentifierField?: string;
	/**
	 * The model bytes. Sent as a transferable so it arrives zero-copy. The host is responsible
	 * for passing a COPY (e.g. `bytes.slice(0)`) so its own cached buffer is not detached.
	 */
	bytes: ArrayBuffer;
}

/** One model inside a `loadFederation` payload. */
export interface FederationModel {
	/** Host identity of this model. Echoed on each of its elements as `ElementDescriptor.modelId`. */
	modelId: string;
	name: string;
	format: ModelFormat;
	/**
	 * The model bytes. Sent as a transferable so it arrives zero-copy. The host is responsible
	 * for passing a COPY (e.g. `bytes.slice(0)`) so its own cached buffer is not detached.
	 */
	bytes: ArrayBuffer;
}

/**
 * Replace the scene with several models that share one world coordinate system. The viewer frames
 * the combined scene once, after every model has loaded, and answers with a single `modelLoaded`
 * (or `loadError` if any model fails).
 */
export interface LoadFederationMessage {
	type: 'loadFederation';
	models: FederationModel[];
	/** Include element metadata in the modelLoaded response. */
	includeElementProperties?: boolean;
	/** Optional custom XKT property field to expose as each property's identifier. */
	propertyIdentifierField?: string;
}

/** Add an initially hidden, display-only XKT model to an opened 3D document's scene. */
export interface LoadSupplementalModelMessage {
	type: 'loadSupplementalModel';
	/** Unique to this load attempt. Retain the same ID when showing or hiding its loaded geometry. */
	modelId: string;
	bytes: ArrayBuffer;
}

/** Cancel a pending supplemental model or release its loaded geometry. */
export interface RemoveSupplementalModelMessage {
	type: 'removeSupplementalModel';
	modelId: string;
}

/** Add an initially hidden XKT model with its own selectable, indexed elements. */
export interface LoadIndexedModelMessage {
	type: 'loadIndexedModel';
	attemptId: string;
	modelId: string;
	name: string;
	bytes: ArrayBuffer;
	propertyIdentifierField?: string;
}

/** Cancel or remove only this attempt, even if a retry uses the same model ID. */
export interface RemoveIndexedModelMessage {
	type: 'removeIndexedModel';
	attemptId: string;
}

/** Frame the visible, indexed models after the initial aggregate queue has settled. */
export interface FitIndexedModelsMessage {
	type: 'fitIndexedModels';
}

/** Show or hide whole models loaded in the current scene. */
export interface SetModelVisibilityMessage {
	type: 'setModelVisibility';
	modelIds: string[];
	visible: boolean;
}

/** Adjust one loaded model by its host-supplied ID. Transparency ranges from 0 to 100. */
export interface SetModelTransparencyMessage {
	type: 'setModelTransparency';
	modelId: string;
	transparencyPercent: number;
}

export interface ViewerCategoryPresentation {
	elementIds: string[];
	enabled: boolean;
	/** 0 preserves native appearance. 100 hides the geometry. */
	transparencyPercent: number;
}

/** Replace category membership and presentation for the loaded scene. */
export interface SetCategoryPresentationMessage {
	type: 'setCategoryPresentation';
	categories: ViewerCategoryPresentation[];
}

/** Replace the set of individually hidden elements in the loaded scene. */
export interface SetHiddenElementsMessage {
	type: 'setHiddenElements';
	elementIds: string[];
}

export interface SetCommentMarkersMessage {
	type: 'setCommentMarkers';
	markers: CommentMarker[];
}

/**
 * Mark one comment marker as current; `null` clears it. Keyed on the marker, not its element:
 * several markers can share an element, and a point-anchored one has no element at all.
 */
export interface SetSelectedMarkerMessage {
	type: 'setSelectedMarker';
	id: string | null;
}

/** Mark one comment marker as transiently hovered; `null` clears the hover pulse. */
export interface SetHoveredMarkerMessage {
	type: 'setHoveredMarker';
	id: string | null;
}

export interface FocusElementMessage {
	type: 'focusElement';
	elementId: string;
	/** For a group node, the geometric descendants to frame together; absent for a leaf. */
	memberIds?: string[];
}

/**
 * Highlight and frame the element whose `InstanceGuid` metadata matches `instanceId`.
 * The viewer already keeps that property on each loaded entity, so the host does not send the
 * xeokit id. `modelId` limits the search to one federation model.
 */
export interface FocusInstanceMessage {
	type: 'focusInstance';
	modelId?: string;
	instanceId: string;
}

export interface SetCameraMessage {
	type: 'setCamera';
	camera: CameraState;
}

export interface SelectElementMessage {
	type: 'selectElement';
	/** null clears the current selection. */
	elementId: string | null;
	/** For a group node, the geometric descendants to highlight together; absent for a leaf. */
	memberIds?: string[];
}

export interface ClearModelMessage {
	type: 'clearModel';
}

/** Zoom in, out (progressive — a fraction of the current level), or reset to the 100% fit view. */
export type ZoomDirection = 'in' | 'out' | 'reset';

/**
 * Step the zoom. The viewer owns the level and dollies the camera to match, so toolbar and wheel stay
 * in sync; it replies with `zoomChanged`.
 */
export interface ZoomMessage {
	type: 'zoom';
	direction: ZoomDirection;
	/** Take a much smaller step (the host sends this when Ctrl is held). Ignored by `reset`. */
	fine?: boolean;
}

/**
 * How the model is presented. `2d` is the fixed view for drawings: the camera looks straight down the
 * model's flat axis and rotation is disabled, leaving panning and zooming live. The two 3D modes
 * orbit freely and differ only in which source axis is taken as up — models are rotated to match.
 *
 * The viewer chooses the mode when a model loads (`2d` for geometry it measures as flat, `3d-y-up`
 * otherwise) and reports it with `modelLoaded`; the host may then switch it.
 */
export type ViewMode = '2d' | '3d-y-up' | '3d-z-up';

/** What a viewer starts in, and what it falls back to for a model it does not measure as flat. */
export const DEFAULT_VIEW_MODE: ViewMode = '3d-y-up';

export interface SetViewModeMessage {
	type: 'setViewMode';
	mode: ViewMode;
}

/**
 * Turn the fixed 2D view a quarter turn clockwise on screen, about the current target. A drawing
 * carries no page orientation through the model file, so which way is up is a guess the viewer makes
 * on load; this lets it be corrected. Ignored outside `2d`, where rotation is the camera's own job.
 */
export interface RotateViewMessage {
	type: 'rotateView';
}

/** Isolate the given elements (X-ray everything else); `null` clears the isolation. */
export interface IsolateElementMessage {
	type: 'isolateElement';
	elementIds: string[] | null;
	/** Explicit isolation controls that are active, before expanding their geometry. */
	activeTargetIds?: string[];
}

/**
 * What a click in the 3D view does: pick an element (`select`), place the two ends of a distance
 * measurement (`measure`), or anchor a note to the clicked element (`noteElement`) / to the exact
 * clicked surface point (`notePoint`). Only one is active at a time — the viewer suppresses element
 * picking and comment-marker clicks for every tool other than `select`.
 *
 * The note tools stay armed until the viewer accepts an anchor or placement is cancelled.
 */
export type ViewerTool = 'select' | 'measure' | 'noteElement' | 'notePoint';

/** Switch the active pointer tool. Leaving `measure` discards the measurement on screen. */
export interface SetToolMessage {
	type: 'setTool';
	tool: ViewerTool;
}

/** Enable the element note action only while the host permits new notes. */
export interface SetSceneNoteActionsMessage {
	type: 'setSceneNoteActions';
	enabled: boolean;
}

export type SectionCutDirection = 'x' | 'y+' | 'y-' | 'z+' | 'z-';
export type SectionCutSideDirection = Exclude<SectionCutDirection, 'x'>;

/** Commands for the transient section tool. The viewer owns its face frame and world offsets. */
export type SectionCutCommand =
	| { action: 'open' | 'close' | 'reset' | 'pauseForNote' }
	| { action: 'setEnabled'; enabled: boolean }
	| { action: 'selectDirection' | 'reverse'; direction: SectionCutDirection }
	| { action: 'move'; direction: SectionCutDirection; positionPercent: number }
	| { action: 'add' | 'remove'; direction: SectionCutSideDirection }
	| { action: 'preview'; direction: SectionCutSideDirection | null };

export interface SectionCutCommandMessage {
	type: 'sectionCutCommand';
	command: SectionCutCommand;
}

/**
 * The unit a model's world coordinates are authored in. Like the up-axis, this describes the model
 * rather than the presentation: it tells the viewer how to read the geometry, so measurements come
 * out as real lengths. The label's own unit is chosen per measurement from its magnitude.
 */
export type ModelUnit = 'mm' | 'cm' | 'm';

/** Set how the model's coordinates are interpreted. Re-labels the measurement already on screen. */
export interface SetModelUnitMessage {
	type: 'setModelUnit';
	unit: ModelUnit;
}

export interface ViewerAppearance {
	showGroundGrid: boolean;
	/** Six-digit sRGB color, including the leading #. */
	backgroundColor: string;
}

export const DEFAULT_VIEWER_APPEARANCE: Readonly<ViewerAppearance> = {
	showGroundGrid: false,
	backgroundColor: '#ffffff'
};

export interface SetViewerAppearanceMessage {
	type: 'setViewerAppearance';
	appearance: ViewerAppearance;
}

export type HostToViewerMessage =
	| InitMessage
	| LoadModelMessage
	| LoadFederationMessage
	| LoadSupplementalModelMessage
	| RemoveSupplementalModelMessage
	| LoadIndexedModelMessage
	| RemoveIndexedModelMessage
	| FitIndexedModelsMessage
	| SetModelVisibilityMessage
	| SetModelTransparencyMessage
	| SetCategoryPresentationMessage
	| SetHiddenElementsMessage
	| SetCommentMarkersMessage
	| SetSelectedMarkerMessage
	| SetHoveredMarkerMessage
	| FocusElementMessage
	| FocusInstanceMessage
	| SetCameraMessage
	| SelectElementMessage
	| ClearModelMessage
	| ZoomMessage
	| SetViewModeMessage
	| RotateViewMessage
	| IsolateElementMessage
	| SetToolMessage
	| SetSceneNoteActionsMessage
	| SectionCutCommandMessage
	| SetModelUnitMessage
	| SetViewerAppearanceMessage;

// ── Viewer → Host ────────────────────────────────────────────────────────────

export interface ReadyMessage {
	type: 'ready';
	protocolVersion: number;
	elementVisibilitySupported?: true;
	supplementalModelsSupported?: true;
	indexedModelsSupported?: true;
	sectionCutsSupported?: true;
}

/** Acknowledges one supplemental load without reporting any elements or changing primary state. */
export type SupplementalModelLoadResultMessage = {
	type: 'supplementalModelLoadResult';
	modelId: string;
} & ({ status: 'loaded' | 'canceled' } | { status: 'failed'; message: string });

/** Acknowledge one indexed model and report its descriptors without replacing the scene. */
export type IndexedModelLoadResultMessage = {
	type: 'indexedModelLoadResult';
	attemptId: string;
} & (
	| { status: 'loaded'; elements: ElementDescriptor[] }
	| { status: 'canceled' }
	| { status: 'failed'; message: string }
);

export interface IndexedModelsFramedMessage {
	type: 'indexedModelsFramed';
	viewMode: ViewMode;
}

export interface ModelLoadedMessage {
	type: 'modelLoaded';
	name: string;
	elements: ElementDescriptor[];
	/** Confirms the metadata request was supported, including when the file has no values. */
	elementPropertiesIncluded?: boolean;
	/** World-space AABB [xMin,yMin,zMin, xMax,yMax,zMax]. */
	aabb: number[];
	/** The mode the viewer chose for this model — `2d` when it measured the geometry as flat. */
	viewMode: ViewMode;
}

export interface LoadErrorMessage {
	type: 'loadError';
	message: string;
}

export interface ElementSelectedMessage {
	type: 'elementSelected';
	/** null means the selection was cleared. */
	elementId: string | null;
	label?: string;
	worldPos?: [number, number, number];
	camera?: CameraState;
	/**
	 * Value of the element's `InstanceGuid` metadata property — the host's key for looking the element
	 * up in its own records. Absent when the selection was cleared, or when the model carries no such
	 * property for this element.
	 */
	instanceGuid?: string;
}

/** An action chosen for the object hit by a right click in the XKT scene. */
export interface SceneElementActionMessage {
	type: 'sceneElementAction';
	action: 'hide' | 'isolate' | 'note';
	elementId: string;
}

/** A scene-wide action that clears one visibility override, independent of the hit object. */
export interface SceneResetActionMessage {
	type: 'sceneResetAction';
	action: 'clearIsolation' | 'restoreHiddenElements';
}

export type SceneMenuActionMessage = SceneElementActionMessage | SceneResetActionMessage;

export interface CommentMarkerClickedMessage {
	type: 'commentMarkerClicked';
	/** Marker identity as supplied in `CommentMarker.id` (falls back to the element id). */
	id: string;
	/** The element the marker is pinned to; null for a marker anchored purely in space. */
	elementId: string | null;
	camera: CameraState;
}

/**
 * The user placed a note anchor and the viewer is returning to `select`. The host opens its
 * create dialog and mirrors that tool change.
 */
export interface NotePlacedMessage {
	type: 'notePlaced';
	/** Which note tool produced this: anchored to the element, or to the exact clicked point. */
	mode: 'element' | 'point';
	/** The element under the click, or null for a surface without a corresponding element record. */
	elementId: string | null;
	label?: string;
	/** The exact clicked surface point, in canonical coordinates. Only sent for `mode: 'point'`. */
	worldPos?: [number, number, number];
	camera: CameraState;
}

/** The user canceled note placement in the iframe. */
export interface NotePlacementCancelledMessage {
	type: 'notePlacementCancelled';
}

export interface CameraChangedMessage {
	type: 'cameraChanged';
	camera: CameraState;
}

/** The current magnification percentage after a zoom step (wheel or toolbar). */
export interface ZoomChangedMessage {
	type: 'zoomChanged';
	percent: number;
}

export interface SectionCutPlaneState {
	readonly direction: SectionCutDirection;
	/** UI position on the 0–100 scale, including while the plane is inactive. */
	readonly positionPercent: number;
	readonly moved: boolean;
	readonly reversed: boolean;
}

export type SectionCutState =
	| { readonly kind: 'closed' }
	| { readonly kind: 'pickingFace' }
	| {
			readonly kind: 'configured';
			readonly enabled: boolean;
			readonly activeDirection: SectionCutDirection;
			readonly planes: readonly SectionCutPlaneState[];
			readonly addableDirections: readonly SectionCutSideDirection[];
			readonly hidesWholeModel?: boolean;
	  };

/** Availability for the current model and view mode, plus the section panel state. */
export interface SectionCutChangedMessage {
	type: 'sectionCutChanged';
	available: boolean;
	section: SectionCutState;
}

export type ViewerToHostMessage =
	| ReadyMessage
	| ModelLoadedMessage
	| LoadErrorMessage
	| SupplementalModelLoadResultMessage
	| IndexedModelLoadResultMessage
	| IndexedModelsFramedMessage
	| ElementSelectedMessage
	| SceneMenuActionMessage
	| CommentMarkerClickedMessage
	| NotePlacedMessage
	| NotePlacementCancelledMessage
	| CameraChangedMessage
	| ZoomChangedMessage
	| SectionCutChangedMessage;

// ── Envelope ─────────────────────────────────────────────────────────────────

export type ProtocolPayload = HostToViewerMessage | ViewerToHostMessage;

export interface Envelope<T extends ProtocolPayload = ProtocolPayload> {
	channel: typeof PROTOCOL_CHANNEL;
	protocolVersion: number;
	payload: T;
}

/** Type guard: is this an envelope belonging to our channel and protocol version? */
export function isEnvelope(data: unknown): data is Envelope {
	if (typeof data !== 'object' || data === null) return false;
	const e = data as Partial<Envelope>;
	return (
		e.channel === PROTOCOL_CHANNEL &&
		e.protocolVersion === PROTOCOL_VERSION &&
		typeof e.payload === 'object' &&
		e.payload !== null &&
		typeof (e.payload as ProtocolPayload).type === 'string'
	);
}

export function wrap<T extends ProtocolPayload>(payload: T): Envelope<T> {
	return { channel: PROTOCOL_CHANNEL, protocolVersion: PROTOCOL_VERSION, payload };
}
