// Small response helpers shared by the library API routes.

import { NextResponse } from 'next/server';
import { getLibrary } from './index.js';

/** { library } or { response } (503) when the database can't be opened. */
export function openLibraryOr503() {
    try {
        return { library: getLibrary() };
    } catch (error) {
        console.error('[library]', error);
        return { response: NextResponse.json({ error: `Library unavailable: ${error.message}` }, { status: 503 }) };
    }
}
