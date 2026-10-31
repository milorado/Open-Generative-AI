import { NextResponse } from 'next/server';
import { openLibraryOr503 } from '@/lib/library/http';
import { scheduleCopies } from '@/lib/library/copy';

// /api/library/<id>
//   GET                        one item
//   PATCH { favorite?, tags?, title?, notes?, retryCopy? }   -> the updated item
//   DELETE                     removes the item's row and its local file in
//                              DATA_DIR/media. Nothing is deleted on fal (or any
//                              backend), and the job stays in the spend ledger.

export const dynamic = 'force-dynamic';

const notFound = () => NextResponse.json({ error: 'Not found' }, { status: 404 });

export async function GET(request, { params }) {
    const { id } = await params;
    const { library, response } = openLibraryOr503();
    if (response) return response;
    const item = library.getItem(id);
    return item ? NextResponse.json({ item }) : notFound();
}

export async function PATCH(request, { params }) {
    const { id } = await params;
    const { library, response } = openLibraryOr503();
    if (response) return response;
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return NextResponse.json({ error: 'Expected a JSON object body' }, { status: 400 });
    }
    if (body.favorite !== undefined && typeof body.favorite !== 'boolean') {
        return NextResponse.json({ error: 'favorite must be true or false' }, { status: 400 });
    }
    if (body.tags !== undefined && !(Array.isArray(body.tags) && body.tags.every((t) => typeof t === 'string'))) {
        return NextResponse.json({ error: 'tags must be an array of strings' }, { status: 400 });
    }
    if (body.title !== undefined && body.title !== null && typeof body.title !== 'string') {
        return NextResponse.json({ error: 'title must be a string or null' }, { status: 400 });
    }
    if (body.notes !== undefined && body.notes !== null && typeof body.notes !== 'string') {
        return NextResponse.json({ error: 'notes must be a string or null' }, { status: 400 });
    }
    const item = library.updateItem(id, { favorite: body.favorite, tags: body.tags, title: body.title, notes: body.notes });
    if (!item) return notFound();
    if (body.retryCopy === true && library.retryCopy(id)) scheduleCopies(library);
    return NextResponse.json({ item: library.getItem(id) });
}

export async function DELETE(request, { params }) {
    const { id } = await params;
    const { library, response } = openLibraryOr503();
    if (response) return response;
    const result = library.deleteItem(id);
    return result ? NextResponse.json({ deleted: true, ...result }) : notFound();
}
