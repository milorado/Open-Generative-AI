import { NextResponse } from 'next/server';
import packageJson from '../../../package.json';

// GET /api/health: liveness probe for the Docker HEALTHCHECK, deploy/deploy.sh
// and uptime monitors. Public (see PUBLIC_API_PATHS in proxy.js), needs no
// session, calls nothing upstream and reveals nothing beyond the app version.
// APP_COMMIT is baked into the image at build time by deploy/deploy.sh.

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const VERSION = process.env.APP_COMMIT ? `${packageJson.version}+${process.env.APP_COMMIT}` : packageJson.version;

export function GET() {
    return NextResponse.json({ ok: true, version: VERSION }, { headers: { 'Cache-Control': 'no-store' } });
}
