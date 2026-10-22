import { NextResponse } from 'next/server';
import { openLibraryOr503 } from '@/lib/library/http';
import { parseListQuery } from '@/lib/library/db';
import { scheduleCopies } from '@/lib/library/copy';

// GET /api/library   the asset library: every output of every gateway job.
//   ?kind=image|video|audio  &model=<endpoint>  &q=<text in prompt/title/model>
//   &tag=<tag>  &favorite=1  &from=YYYY-MM-DD  &to=YYYY-MM-DD (inclusive, UTC)
//   &limit=1..200 (48)  &offset=N  &facets=1 (models/tags/kinds present)
// -> { items, total, offset, limit, nextOffset, facets? }
// Single items: /api/library/<id> (GET, PATCH, DELETE).

export const dynamic = 'force-dynamic';

export async function GET(request) {
    const { library, response } = openLibraryOr503();
    if (response) return response;
    const params = new URL(request.url).searchParams;
    const result = library.listItems(parseListQuery(params));
    if (params.get('facets') === '1') result.facets = library.facets();
    // Anything still waiting for its local copy (e.g. after a restart) gets queued.
    scheduleCopies(library);
    return NextResponse.json(result);
}
