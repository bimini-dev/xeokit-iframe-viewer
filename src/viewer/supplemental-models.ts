import type { SceneModel } from '@xeokit/xeokit-sdk';
import { applyNativeOpacityFactor } from './native-opacity';

interface SupplementalModel {
	abort: AbortController;
	sceneModel?: SceneModel;
	visible: boolean;
	opacity: number;
}

/** Owns display-only models independently of the primary model's element and presentation indexes. */
export class SupplementalModels {
	private readonly models = new Map<string, SupplementalModel>();
	private readonly objects = new WeakSet<object>();

	constructor(
		private readonly loadHiddenXkt: (
			bytes: ArrayBuffer,
			signal: AbortSignal
		) => Promise<SceneModel>,
		private readonly redraw: () => void
	) {}

	async load(modelId: string, bytes: ArrayBuffer): Promise<'loaded' | 'canceled'> {
		if (!modelId || this.models.has(modelId)) throw new Error('Invalid supplemental model ID.');
		const entry: SupplementalModel = { abort: new AbortController(), visible: false, opacity: 1 };
		this.models.set(modelId, entry);
		try {
			const model = await this.loadHiddenXkt(bytes, entry.abort.signal);
			// Cancellation and replacement can arrive before an already-decoded model is acknowledged.
			if (entry.abort.signal.aborted) {
				model.destroy();
				return 'canceled';
			}
			const objects = Object.values(model.objects);
			if (!objects.length) {
				model.destroy();
				throw new Error('The supplemental XKT contains no geometry.');
			}
			for (const object of objects) this.objects.add(object);
			entry.sceneModel = model;
			return 'loaded';
		} catch (error: unknown) {
			if (entry.abort.signal.aborted) return 'canceled';
			this.models.delete(modelId);
			throw error;
		}
	}

	remove(modelId: string): void {
		const entry = this.models.get(modelId);
		if (!entry) return;
		this.models.delete(modelId);
		entry.abort.abort();
		entry.sceneModel?.destroy();
	}

	clear(): void {
		for (const modelId of this.models.keys()) this.remove(modelId);
	}

	hasObject(object: object | undefined): boolean {
		return object !== undefined && this.objects.has(object);
	}

	/** Include visible supplemental geometry only for one synchronous section-surface pick. */
	withSurfacePicking<T>(pick: () => T): T {
		const enabled: SceneModel[] = [];
		try {
			for (const { sceneModel } of this.models.values()) {
				if (!sceneModel?.visible || sceneModel.pickable) continue;
				enabled.push(sceneModel);
				sceneModel.pickable = true;
			}
			return pick();
		} finally {
			for (const model of enabled) model.pickable = false;
		}
	}

	setVisible(modelId: string, visible: boolean): void {
		const entry = this.models.get(modelId);
		if (!entry?.sceneModel || entry.visible === visible) return;
		entry.visible = visible;
		entry.sceneModel.visible = visible && entry.opacity > 0;
	}

	/** Returns whether the opacity changed the model's visibility. */
	setOpacity(modelId: string, opacity: number): boolean {
		const entry = this.models.get(modelId);
		if (!entry?.sceneModel || entry.opacity === opacity) return false;
		const wasVisible: boolean = entry.sceneModel.visible;
		entry.opacity = opacity;
		entry.sceneModel.visible = entry.visible && opacity > 0;
		for (const object of Object.values(entry.sceneModel.objects))
			applyNativeOpacityFactor(object, opacity);
		this.redraw();
		return wasVisible !== entry.sceneModel.visible;
	}

	setMatrix(matrix: number[]): void {
		for (const entry of this.models.values()) {
			if (entry.sceneModel) entry.sceneModel.matrix = matrix;
		}
	}
}
