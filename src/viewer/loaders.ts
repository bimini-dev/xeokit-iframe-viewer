// Geometry loaders ported from the V7 reference (buildJsonModel / XKT metadata). Input is an
// in-memory ArrayBuffer/text received over postMessage instead of a File from an <input>.

import { SceneModel, type MetaScene, type Scene } from '@xeokit/xeokit-sdk';
import type { ElementProperty } from '../protocol';
import type { BuiltModel, EntityRecord, ModelData, XktViewKind } from './types';

// ── Plain JSON model ─────────────────────────────────────────────────────────
export function buildJsonModel(
	scene: Scene,
	data: ModelData,
	uid: number,
	color: number[]
): BuiltModel {
	const prefix = 'm' + uid + '::';
	const sm = new SceneModel(scene, { id: 'm' + uid, isModel: true, dtxEnabled: false });

	let triCount = 0;
	for (const mesh of data.meshes ?? []) {
		const isLines = mesh.primitive === 'lines';
		const meshColor =
			Array.isArray(mesh.color) && mesh.color.length >= 3
				? [mesh.color[0], mesh.color[1], mesh.color[2]]
				: color;
		const opacity = typeof mesh.opacity === 'number' ? mesh.opacity : 1.0;
		const cfg = {
			id: prefix + mesh.id + '_m',
			primitive: isLines ? 'lines' : 'triangles',
			positions: mesh.positions,
			indices: mesh.indices,
			color: meshColor,
			opacity,
			...(!isLines && Array.isArray(mesh.normals) && mesh.normals.length > 0
				? { normals: mesh.normals }
				: {})
		};
		// xeokit types createMesh's config with ~15 required fields (positions/normals/colors/…),
		// though in practice most are optional; assert past that over-strict signature.
		sm.createMesh(cfg as unknown as Parameters<typeof sm.createMesh>[0]);
		if (!isLines) triCount += (mesh.indices?.length ?? 0) / 3;
	}

	const meshById = new Map((data.meshes ?? []).map((m) => [m.id, m] as const));
	const entities: EntityRecord[] = [];
	for (const entity of data.entities ?? []) {
		const sceneId = prefix + entity.id;
		let dot = color;
		if (entity.meshIds?.length) {
			const md = meshById.get(entity.meshIds[0]);
			if (md && Array.isArray(md.color) && md.color.length >= 3) dot = md.color;
		}
		entities.push({
			id: entity.id,
			label: entity.label ?? entity.id,
			meshIds: entity.meshIds,
			properties: entity.properties
				? Object.entries(entity.properties).map(([name, value]) => ({ name, value }))
				: undefined,
			// Plain-JSON models are flat — no structure hierarchy to expose.
			hasGeometry: !!entity.meshIds?.length,
			_sceneId: sceneId,
			_dotColor: dot
		});
		if (entity.meshIds?.length) {
			sm.createEntity({
				id: sceneId,
				meshIds: entity.meshIds.map((id: string) => prefix + id + '_m'),
				isObject: true
			});
		}
	}

	sm.finalize();
	return { sm, entities, triCount };
}

// ── XKT metadata → entity list ────────────────────────────────────────────────
type XktPropertyMetadata = Readonly<Record<string, unknown>>;

interface XktMetadata {
	properties?: readonly XktPropertyMetadata[];
	propertySets?: readonly {
		id?: string | number;
		properties?: readonly (XktPropertyMetadata | number)[];
	}[];
}

const XKT_METADATA_LAYOUT_VERSION = 12;
const XKT_VERSION_MASK = 0x7fff_ffff;
const XKT_COMPRESSED_FLAG = 0x8000_0000;
const HEADER_WORD_BYTES = Uint32Array.BYTES_PER_ELEMENT;
const METADATA_LENGTH_WORD = 2;
const VIEW_KIND_PREFIX_BYTES = 128;
const MAX_COMPRESSED_PREFIX_BYTES = 1024;
const COMPRESSED_CHUNK_BYTES = 64;
const XKT_VIEW_KIND_METADATA_KEY = 'rbcdeViewKind';
const VIEW_KIND_FIRST_MEMBER = new RegExp(
	String.raw`^\s*\{\s*"${XKT_VIEW_KIND_METADATA_KEY}"\s*:\s*"(2d|3d)"\s*[,}]`,
	'i'
);

/** Read the first root metadata member so xeokit can choose a renderer before loading geometry. */
export async function readXktViewKind(bytes: ArrayBuffer): Promise<XktViewKind | undefined> {
	if (bytes.byteLength < (METADATA_LENGTH_WORD + 1) * HEADER_WORD_BYTES) return undefined;
	const header = new DataView(bytes);
	const version = header.getUint32(0, true);
	if ((version & XKT_VERSION_MASK) !== XKT_METADATA_LAYOUT_VERSION) return undefined;

	const compressed = (version & XKT_COMPRESSED_FLAG) !== 0;
	const length = header.getUint32(METADATA_LENGTH_WORD * HEADER_WORD_BYTES, true);
	const offsetOrBlockCount = header.getUint32(HEADER_WORD_BYTES, true);
	// Metadata is the first block. The compressed header has a length per block; the
	// uncompressed header supplies the absolute offset of each block alongside its length.
	const offset = compressed ? (offsetOrBlockCount + 2) * HEADER_WORD_BYTES : offsetOrBlockCount;
	if (
		offset < (METADATA_LENGTH_WORD + 1) * HEADER_WORD_BYTES ||
		offset + length > bytes.byteLength
	) {
		return undefined;
	}

	try {
		const limit = compressed ? MAX_COMPRESSED_PREFIX_BYTES : VIEW_KIND_PREFIX_BYTES;
		const input = new Uint8Array(bytes, offset, Math.min(length, limit));
		const prefix = compressed ? await inflateMetadataPrefix(input) : input;
		const kind = VIEW_KIND_FIRST_MEMBER.exec(new TextDecoder().decode(prefix))?.[1]?.toLowerCase();
		return kind === '2d' || kind === '3d' ? kind : undefined;
	} catch {
		// Leave XKT parsing and error reporting to the geometry loader.
		return undefined;
	}
}

/** Reads the view kind once the SDK has decoded files without a readable metadata prefix. */
export function readEmbeddedXktViewKind(metadata: unknown): XktViewKind | undefined {
	if (!metadata || typeof metadata !== 'object' || !(XKT_VIEW_KIND_METADATA_KEY in metadata)) {
		return undefined;
	}
	const value: unknown = metadata[XKT_VIEW_KIND_METADATA_KEY];
	const kind: string | undefined = typeof value === 'string' ? value.toLowerCase() : undefined;
	return kind === '2d' || kind === '3d' ? kind : undefined;
}

/** Stop after the prefix and leave the full compressed metadata for xeokit. */
async function inflateMetadataPrefix(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
	let offset = 0;
	const input = new ReadableStream<Uint8Array<ArrayBuffer>>({
		pull(controller): void {
			if (offset === bytes.byteLength) {
				controller.close();
				return;
			}
			const chunk = bytes.subarray(offset, offset + COMPRESSED_CHUNK_BYTES);
			offset += chunk.byteLength;
			controller.enqueue(chunk);
		}
	});
	const reader = input.pipeThrough(new DecompressionStream('deflate')).getReader();
	const prefix = new Uint8Array(VIEW_KIND_PREFIX_BYTES);
	let written = 0;
	try {
		while (written < prefix.byteLength) {
			const { done, value } = await reader.read();
			if (done) break;
			const chunk = value.subarray(0, prefix.byteLength - written);
			prefix.set(chunk, written);
			written += chunk.byteLength;
		}
	} catch {
		// A capped zlib stream may end before its trailer even when it yielded a usable prefix.
	} finally {
		await reader.cancel().catch(() => undefined);
	}
	return prefix.subarray(0, written);
}

/** Capture the requested field before xeokit converts the embedded records to Property instances. */
export function readXktPropertyIdentifiers(
	metadata: unknown,
	field: string
): ReadonlyMap<string, ReadonlyMap<number, string>> {
	const bySet = new Map<string, ReadonlyMap<number, string>>();
	if (!metadata || typeof metadata !== 'object') return bySet;

	const data = metadata as XktMetadata;
	for (const set of data.propertySets ?? []) {
		if (set.id === undefined) continue;
		const identifiers = new Map<number, string>();
		for (const [index, entry] of (set.properties ?? []).entries()) {
			// XKT can reference a shared property by its index instead of storing it inline.
			const property = typeof entry === 'number' ? data.properties?.[entry] : entry;
			const value = property && Object.hasOwn(property, field) ? property[field] : undefined;
			if (typeof value === 'string' && value.trim()) identifiers.set(index, value.trim());
		}
		if (identifiers.size > 0) bySet.set(String(set.id), identifiers);
	}
	return bySet;
}

export function buildXktEntityList(
	metaScene: MetaScene,
	scene: Scene,
	smId: string,
	color: number[],
	modelName: string,
	identifiersBySet?: ReadonlyMap<string, ReadonlyMap<number, string>>
): EntityRecord[] {
	const metaModel = metaScene.metaModels[smId];
	const metaObjs = metaModel ? Object.values(metaModel.metaObjects) : [];
	// Use the host document name for the root label instead of the exporter label.
	const modelLabel: string = modelName.trim();
	const rootIds = new Set<string>((metaModel?.rootMetaObjects ?? []).map((root) => root.id));
	const entities: EntityRecord[] = [];
	for (const mo of metaObjs) {
		// Keep structural/group metaobjects (no geometry of their own) so the host can render the
		// full model hierarchy; they're flagged hasGeometry:false and carry no meshIds.
		const hasGeometry = !!scene.objects[mo.id];
		const properties: ElementProperty[] = [];
		for (const ps of mo.propertySets ?? []) {
			// The original set ID is stable even when xeokit prefixes IDs for federation.
			const identifiers = ps && identifiersBySet?.get(String(ps.originalSystemId));
			for (const [index, p] of (ps?.properties ?? []).entries()) {
				if (typeof p?.name !== 'string') continue;
				// xeokit types Property.value as `any`; narrow it to unknown for our typed record.
				const identifier = identifiers?.get(index);
				properties.push({
					name: p.name,
					value: p.value as unknown,
					...(identifier ? { identifier } : {})
				});
			}
		}
		entities.push({
			id: mo.id,
			label: rootIds.has(mo.id) && modelLabel ? modelLabel : mo.name || mo.id,
			meshIds: hasGeometry ? [mo.id] : undefined,
			properties,
			type: mo.type,
			parentId: mo.parent?.id,
			hasGeometry,
			_sceneId: mo.id,
			_dotColor: color
		});
	}
	return entities;
}
