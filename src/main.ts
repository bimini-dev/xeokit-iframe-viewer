// styles.css is linked from index.html (render-blocking), not imported here — see the comment there.
import { ViewerApp } from './viewer/viewer-app';
import { ViewerBridge } from './bridge';
import { applyStaticI18n } from './i18n';
import type { ModelFormat } from './protocol';
import { installXktTextureUpload } from './viewer/xkt-textures';

applyStaticI18n();
installXktTextureUpload();

const canvas = document.getElementById('xeoCanvas') as HTMLCanvasElement;
const hint = document.getElementById('navHint');
const elementMenu = document.getElementById('sceneElementMenu') as HTMLElement;

const bridge: { ref?: ViewerBridge } = {};

const app = new ViewerApp(
	{ canvas, hint, elementMenu },
	{
		onModelLoaded: (name, elements, aabb, viewMode, includeElementProperties) =>
			bridge.ref?.emit({
				type: 'modelLoaded',
				name,
				elements,
				aabb,
				viewMode,
				...(includeElementProperties ? { elementPropertiesIncluded: true } : {})
			}),
		onLoadError: (message) => bridge.ref?.emit({ type: 'loadError', message }),
		onElementSelected: (elementId, label, worldPos, camera, instanceGuid) =>
			bridge.ref?.emit({
				type: 'elementSelected',
				elementId,
				label,
				worldPos,
				camera,
				instanceGuid
			}),
		onSceneMenuAction: (message) => bridge.ref?.emit(message),
		onSectionCutChanged: (message) => bridge.ref?.emit(message),
		onCommentMarkerClicked: (id, elementId, camera) =>
			bridge.ref?.emit({ type: 'commentMarkerClicked', id, elementId, camera }),
		onNotePlaced: (mode, elementId, label, worldPos, camera) =>
			bridge.ref?.emit({ type: 'notePlaced', mode, elementId, label, worldPos, camera }),
		onNotePlacementCancelled: () => bridge.ref?.emit({ type: 'notePlacementCancelled' }),
		onCameraChanged: (camera) => bridge.ref?.emit({ type: 'cameraChanged', camera }),
		onZoomChanged: (percent) => bridge.ref?.emit({ type: 'zoomChanged', percent })
	}
);

bridge.ref = new ViewerBridge(app);
bridge.ref.start();

// ── About / license dialog (AGPL notices) ──────────────────────────────────────
const aboutVersion = document.getElementById('aboutVersion');
if (aboutVersion) {
	aboutVersion.textContent = `v${__VIEWER_VERSION__} · build ${__VIEWER_COMMIT__.slice(0, 12)}`;
}

const aboutOverlay = document.getElementById('aboutOverlay');
document.getElementById('btnAbout')?.addEventListener('click', () => {
	if (aboutOverlay) aboutOverlay.hidden = false;
});
document.getElementById('btnAboutClose')?.addEventListener('click', () => {
	if (aboutOverlay) aboutOverlay.hidden = true;
});
aboutOverlay?.addEventListener('click', (e) => {
	if (e.target === aboutOverlay) aboutOverlay.hidden = true;
});

// ── Dev-only local file fallback (?dev) ─────────────────────────────────────────
if (new URLSearchParams(location.search).has('dev')) {
	const detectFormat = (name: string): ModelFormat | null => {
		const n = name.toLowerCase();
		if (n.endsWith('.xkt')) return 'xkt';
		if (n.endsWith('.json')) return 'json';
		return null;
	};
	const loadLocal = async (file: File): Promise<void> => {
		const format = detectFormat(file.name);
		if (!format) return;
		await app.loadModel(await file.arrayBuffer(), format, file.name);
	};
	const input = document.getElementById('devFileInput') as HTMLInputElement | null;
	input?.addEventListener('change', async (e) => {
		const files = Array.from((e.target as HTMLInputElement).files ?? []);
		for (const f of files) await loadLocal(f);
		(e.target as HTMLInputElement).value = '';
	});
	document.body.addEventListener('dragover', (e) => e.preventDefault());
	document.body.addEventListener('drop', async (e) => {
		e.preventDefault();
		for (const f of Array.from(e.dataTransfer?.files ?? [])) await loadLocal(f);
	});
	document.getElementById('devBar')?.classList.remove('hidden');
}
