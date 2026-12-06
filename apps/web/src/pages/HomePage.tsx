import { useEffect, useState } from 'react';
import { fetchHealth } from '../lib/api/health';

type ApiStatus = { state: 'loading' } | { state: 'ok'; version: string } | { state: 'unreachable' };

export function HomePage() {
  const [status, setStatus] = useState<ApiStatus>({ state: 'loading' });

  useEffect(() => {
    const controller = new AbortController();

    fetchHealth(controller.signal)
      .then((health) => {
        setStatus({ state: 'ok', version: health.version });
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setStatus({ state: 'unreachable' });
        }
      });

    return () => {
      controller.abort();
    };
  }, []);

  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-6 bg-slate-950 px-6 text-slate-100">
      <div className="text-center">
        <h1 className="text-4xl font-semibold tracking-tight">CodeAtlas</h1>
        <p className="mt-2 text-slate-400">AI-powered GitHub repository intelligence</p>
      </div>
      <ApiStatusBadge status={status} />
    </main>
  );
}

function ApiStatusBadge({ status }: { status: ApiStatus }) {
  const base = 'rounded-full border px-4 py-1.5 text-sm';

  if (status.state === 'loading') {
    return (
      <p role="status" className={`${base} border-slate-700 text-slate-400`}>
        Checking API…
      </p>
    );
  }

  if (status.state === 'ok') {
    return (
      <p role="status" className={`${base} border-emerald-700 bg-emerald-950 text-emerald-300`}>
        API online · v{status.version}
      </p>
    );
  }

  return (
    <p role="alert" className={`${base} border-red-800 bg-red-950 text-red-300`}>
      API unreachable. Start it with <code className="font-mono">npm run dev</code>.
    </p>
  );
}
