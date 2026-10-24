// Resolves the model a rig / animate / export request works on. The studio
// sends the gateway request id of an earlier job (source_request_id); this
// turns it into what Tripo's `input` accepts and, for the fal (Meshy) rigging
// backup, a public model URL. The library lookup and the upload are passed in,
// so this file stays testable without a database or network.

import { decodeRequestId } from './models.js';

const badRequest = (message, status = 400) => Object.assign(new Error(message), { httpStatus: status });
const isHttps = (v) => {
    try { return new URL(v).protocol === 'https:'; } catch { return false; }
};

/**
 * @param {string} sourceRequestId  gateway request id of the job that made the model
 * @param {{ outputsFor: (id: string) => Array<{ url, local_path, kind, content_type }>, uploadLocal?: (output) => Promise<string> }} deps
 * @returns {Promise<{ tripoInput: string, publicUrl: string | null, tripoTask: { endpoint, taskId } | null }>}
 *   tripoInput: a Tripo task id (anything Tripo made), a public model URL,
 *   or a file_token from uploading the library's own copy.
 */
export async function resolveModelSource(sourceRequestId, { outputsFor, uploadLocal } = {}) {
    if (typeof sourceRequestId !== 'string' || !sourceRequestId) throw badRequest('Pick a model made in the studio first.');
    const tripoTask = decodeRequestId(sourceRequestId);
    const outputs = outputsFor(sourceRequestId) || [];
    const model = outputs.find((o) => o.kind === 'model') || null;
    const publicUrl = model && isHttps(model.url) ? model.url : null;

    // Anything Tripo made (model, rig, animation, export): its own task id. The
    // docs only promise generation task ids, but converting by URL dropped the
    // animation curves (tested 2026-10-24) and converting by task id kept them.
    if (tripoTask) return { tripoInput: tripoTask.taskId, publicUrl, tripoTask };
    if (!model) throw badRequest('That model is not in the Library (yet). Wait until it has finished saving, or make a new one.');
    if (publicUrl) return { tripoInput: publicUrl, publicUrl, tripoTask };
    if (model.local_path && uploadLocal) return { tripoInput: await uploadLocal(model), publicUrl: null, tripoTask };
    throw badRequest('That model has no copy Tripo can read.');
}
