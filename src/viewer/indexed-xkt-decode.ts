import type { SceneModel, XKTLoaderPlugin } from '@xeokit/xeokit-sdk';

type InlineParser = (this: XKTLoaderPlugin, ...args: unknown[]) => Promise<void>;
type InlineLoader = XKTLoaderPlugin & { _parseModel?: InlineParser };

/**
 * xeokit starts the async parser for inline bytes and finalizes without awaiting it. An indexed
 * load needs both results so a rejected parse cannot acknowledge a partially decoded model.
 */
export function loadIndexedXkt(
	loader: XKTLoaderPlugin,
	params: Parameters<XKTLoaderPlugin['load']>[0]
): { model: SceneModel; decoded?: Promise<void> } {
	const inline: InlineLoader = loader;
	const parser: InlineParser | undefined = inline._parseModel;
	if (!parser) return { model: loader.load(params) };

	const hasOwnParser: boolean = Object.hasOwn(inline, '_parseModel');
	let decoded: Promise<void> | undefined;
	inline._parseModel = function (this: XKTLoaderPlugin, ...args: unknown[]): Promise<void> {
		const result: Promise<void> = parser.apply(this, args);
		decoded = result;
		// If SDK finalization throws synchronously, there is no caller left to await this promise.
		void result.catch((): void => {});
		return result;
	};

	try {
		const model: SceneModel = inline.load(params);
		return { model, decoded };
	} finally {
		// The inline entry point invokes the parser before returning the scene model.
		if (hasOwnParser) inline._parseModel = parser;
		else delete inline._parseModel;
	}
}
