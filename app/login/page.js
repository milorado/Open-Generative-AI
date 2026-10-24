import { gateMode, sanitizeNextPath } from '@/lib/session';

const STUDIO_NAME = process.env.NEXT_PUBLIC_STUDIO_NAME || 'TomaClip';

export const metadata = {
    title: `Sign in · ${STUDIO_NAME}`,
};

// Read STUDIO_PASSWORD per request, not at build time.
export const dynamic = 'force-dynamic';

// Plain HTML form posting to /api/login, so it works before any JS loads.
export default async function LoginPage({ searchParams }) {
    const params = await searchParams;
    const next = sanitizeNextPath(typeof params?.next === 'string' ? params.next : '');
    const failed = params?.error === '1';
    const mode = gateMode(process.env.STUDIO_PASSWORD, process.env.NODE_ENV);

    return (
        <main className="min-h-screen bg-[#030303] flex items-center justify-center px-4 text-white">
            <div className="w-full max-w-sm bg-[#0a0a0a] border border-white/10 rounded-3xl shadow-2xl p-8 flex flex-col gap-6">
                <div className="flex items-center gap-2.5">
                    <div className="w-8 h-8 bg-[#22d3ee] rounded-lg shadow-lg shadow-[#22d3ee]/20" />
                    <h1 className="text-lg font-bold tracking-tight">{STUDIO_NAME}</h1>
                </div>

                {mode === 'unconfigured' ? (
                    <div className="flex flex-col gap-2 text-sm">
                        <p className="font-semibold text-white">This studio isn&apos;t configured yet.</p>
                        <p className="text-white/50">
                            Set the <code className="text-[#22d3ee]">STUDIO_PASSWORD</code> environment variable on the
                            server and redeploy. Until then the studio is locked so nobody can run generations on
                            its account.
                        </p>
                    </div>
                ) : mode === 'off' ? (
                    <div className="flex flex-col gap-4 text-sm">
                        <p className="text-white/50">
                            No <code className="text-[#22d3ee]">STUDIO_PASSWORD</code> is set, so the password gate is
                            off in development.
                        </p>
                        <a href={next} className="h-11 rounded-xl bg-[#22d3ee] text-black font-semibold flex items-center justify-center hover:bg-[#22d3ee]/90 transition-colors">
                            Continue
                        </a>
                    </div>
                ) : (
                    <form method="post" action="/api/login" className="flex flex-col gap-4">
                        <input type="hidden" name="next" value={next} />
                        <label className="flex flex-col gap-2">
                            <span className="text-xs font-medium text-white/50">Password</span>
                            <input
                                type="password"
                                name="password"
                                required
                                autoFocus
                                autoComplete="current-password"
                                className="h-11 rounded-xl bg-white/[0.03] border border-white/10 px-3 text-sm text-white outline-none focus:border-[#22d3ee]/60 transition-colors"
                            />
                        </label>
                        {failed && <p className="text-xs text-red-400">Wrong password. Try again.</p>}
                        <button
                            type="submit"
                            className="h-11 rounded-xl bg-[#22d3ee] text-black font-semibold hover:bg-[#22d3ee]/90 transition-colors"
                        >
                            Sign in
                        </button>
                    </form>
                )}
            </div>
        </main>
    );
}
