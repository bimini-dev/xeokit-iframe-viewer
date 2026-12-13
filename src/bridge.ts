// postMessage transport for the viewer side of the boundary. Validates origin + envelope,
// dispatches host→viewer messages into the ViewerApp, and emits viewer→host messages.

import {
	isEnvelope,
	wrap,
	PROTOCOL_VERSION,
	type HostToViewerMessage,
	type LoadIndexedModelMessage,
	type LoadSupplementalModelMessage,
	type ViewerToHostMessage
} from './protocol';
import type { ViewerApp } from './viewer/viewer-app';

/**
 * The host origin the viewer trusts. The host app appends `?host=<its-origin>` to the iframe src.
 * When absent (standalone dev), we fall back to '*' with a console warning — never do that in
 * production, which is why the host always sets it.
 */
function resolveHostOrigin(): string {
	const param = new URLSearchParams(location.search).get('host');
	if (param) {
		try {
			return new URL(param).origin;
		} catch {
			/* fall through */
		}
	}
	// Fail closed in production builds: a deployed viewer is always framed by a host that sets ?host
	// origin, so a missing one means a misconfiguration (or an attempt to drive the viewer directly).
	// Return a sentinel that can never equal a real event.origin, so onMessage rejects every message.
	if (import.meta.env.PROD) {
		console.error(
			'[viewer] ?host origin missing — refusing all messages (misconfigured deployment).'
		);
		return '\0no-host';
	}
	console.warn(
		'[viewer] No ?host origin supplied — accepting messages from any origin (dev only).'
	);
	return '*';
}

export class ViewerBridge {
	private hostOrigin = resolveHostOrigin();
	private target: Window = window.parent;

	constructor(private app: ViewerApp) {
		window.addEventListener('message', this.onMessage);
	}

	/** Announce readiness; the host waits for this before sending loadModel. */
	start(): void {
		this.emit({
			type: 'ready',
			protocolVersion: PROTOCOL_VERSION,
			elementVisibilitySupported: true,
			supplementalModelsSupported: true,
			indexedModelsSupported: true,
			sectionCutsSupported: true
		});
	}

	emit(payload: ViewerToHostMessage): void {
		if (!this.target || this.target === window) return;
		this.target.postMessage(wrap(payload), this.hostOrigin);
	}

	private onMessage = (event: MessageEvent): void => {
		if (this.hostOrigin !== '*' && event.origin !== this.hostOrigin) return;
		if (!isEnvelope(event.data)) return;
		const payload = event.data.payload as HostToViewerMessage;
		// Lock onto the exact window/origin that greeted us (defends against multiple embedders).
		if (event.source && this.target !== event.source) this.target = event.source as Window;
		if (this.hostOrigin === '*') this.hostOrigin = event.origin;
		this.dispatch(payload);
	};

	private dispatch(msg: HostToViewerMessage): void {
		switch (msg.type) {
			case 'init':
				this.app.setSceneMenuEnabled(
					msg.sceneElementActions === true,
					msg.sceneResetActions === true
				);
				// The host sends this on iframe load. Re-announce readiness so a 'ready' that raced ahead
				// of the host attaching its listener is not lost.
				this.start();
				break;
			case 'loadModel':
				void this.app.loadModel(msg.bytes, msg.format, msg.name, {
					includeElementProperties: msg.includeElementProperties === true,
					propertyIdentifierField: msg.propertyIdentifierField
				});
				break;
			case 'loadFederation':
				void this.app.loadFederation(msg.models, {
					includeElementProperties: msg.includeElementProperties === true,
					propertyIdentifierField: msg.propertyIdentifierField
				});
				break;
			case 'loadSupplementalModel':
				void this.loadSupplementalModel(msg);
				break;
			case 'removeSupplementalModel':
				this.app.removeSupplementalModel(msg.modelId);
				break;
			case 'loadIndexedModel':
				void this.loadIndexedModel(msg);
				break;
			case 'removeIndexedModel':
				this.app.removeIndexedModel(msg.attemptId);
				break;
			case 'fitIndexedModels':
				this.emit({ type: 'indexedModelsFramed', viewMode: this.app.fitIndexedModels() });
				break;
			case 'setModelVisibility':
				this.app.setModelVisibility(msg.modelIds, msg.visible);
				break;
			case 'setModelTransparency':
				this.app.setModelTransparency(msg.modelId, msg.transparencyPercent);
				break;
			case 'setCategoryPresentation':
				this.app.setCategoryPresentation(msg.categories);
				break;
			case 'setHiddenElements':
				this.app.setHiddenElements(msg.elementIds);
				break;
			case 'setSelectedMarker':
				this.app.setSelectedMarker(msg.id);
				break;
			case 'setHoveredMarker':
				this.app.setHoveredMarker(msg.id);
				break;
			case 'setCommentMarkers':
				this.app.setCommentMarkers(msg.markers);
				break;
			case 'focusElement':
				this.app.focusElement(msg.elementId, msg.memberIds);
				break;
			case 'focusInstance':
				this.app.focusInstance(msg.modelId, msg.instanceId);
				break;
			case 'setCamera':
				this.app.setCamera(msg.camera);
				break;
			case 'selectElement':
				this.app.selectElement(msg.elementId, msg.memberIds);
				break;
			case 'clearModel':
				this.app.clearModel();
				break;
			case 'zoom':
				this.app.zoomStep(msg.direction, msg.fine);
				break;
			case 'setViewMode':
				this.app.setViewMode(msg.mode);
				break;
			case 'rotateView':
				this.app.rotateView();
				break;
			case 'isolateElement':
				this.app.isolateElements(msg.elementIds, msg.activeTargetIds);
				break;
			case 'setTool':
				this.app.setTool(msg.tool);
				break;
			case 'setSceneNoteActions':
				this.app.setSceneNoteActionsEnabled(msg.enabled === true);
				break;
			case 'sectionCutCommand':
				this.app.applySectionCutCommand(msg.command);
				break;
			case 'setModelUnit':
				this.app.setModelUnit(msg.unit);
				break;
			case 'setViewerAppearance':
				this.app.setAppearance(msg.appearance);
				break;
			default: {
				const _exhaustive: never = msg;
				void _exhaustive;
			}
		}
	}

	private async loadSupplementalModel({
		modelId,
		bytes
	}: LoadSupplementalModelMessage): Promise<void> {
		try {
			const status = await this.app.loadSupplementalModel(modelId, bytes);
			this.emit({ type: 'supplementalModelLoadResult', modelId, status });
		} catch (error: unknown) {
			this.emit({
				type: 'supplementalModelLoadResult',
				modelId,
				status: 'failed',
				message: error instanceof Error ? error.message : String(error)
			});
		}
	}

	private async loadIndexedModel({
		attemptId,
		modelId,
		name,
		bytes,
		propertyIdentifierField
	}: LoadIndexedModelMessage): Promise<void> {
		try {
			const elements = await this.app.loadIndexedModel(
				attemptId,
				modelId,
				name,
				bytes,
				propertyIdentifierField
			);
			this.emit(
				elements
					? { type: 'indexedModelLoadResult', attemptId, status: 'loaded', elements }
					: { type: 'indexedModelLoadResult', attemptId, status: 'canceled' }
			);
		} catch (error: unknown) {
			this.emit({
				type: 'indexedModelLoadResult',
				attemptId,
				status: 'failed',
				message: error instanceof Error ? error.message : String(error)
			});
		}
	}
}
