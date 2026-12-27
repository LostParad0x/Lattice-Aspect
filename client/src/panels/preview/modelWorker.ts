import { centre, ModelError, parseModel } from './model3d';

/**
 * The 3D preview's reader (2026-10-27), off the page's thread so a large scan never freezes the window. The file's
 * bytes come in; the placed triangles go back centred on the bed, moved rather than copied.
 */
type Request = { buffer: ArrayBuffer; kind: 'stl' | '3mf' };
const scope = self as unknown as { onmessage: ((e: MessageEvent<Request>) => void) | null; postMessage: (message: unknown, transfer: Transferable[]) => void };

scope.onmessage = (e) => {
  try {
    const model = centre(parseModel(e.data.buffer, e.data.kind));
    const transfer: Transferable[] = [];
    for (const p of model.parts) transfer.push(p.positions.buffer as ArrayBuffer, ...(p.colors ? [p.colors.buffer as ArrayBuffer] : []));
    if (model.thumbnail) transfer.push(model.thumbnail.bytes.buffer as ArrayBuffer);
    scope.postMessage({ ok: true, model }, transfer);
  } catch (err) {
    scope.postMessage({ ok: false, error: err instanceof ModelError ? err.message : `It could not be read (${(err as Error).message}).` }, []);
  }
};
