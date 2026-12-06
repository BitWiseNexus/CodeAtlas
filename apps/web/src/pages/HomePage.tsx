import { useQuery } from '@tanstack/react-query';
import { ErrorMessage } from '../components/ErrorMessage';
import { UserMenu } from '../features/auth/UserMenu';
import { fetchHealth } from '../lib/api/health';

export function HomePage() {
  const health = useQuery({
    queryKey: ['health'],
    queryFn: ({ signal }) => fetchHealth(signal),
  });

  return (
    <main className="relative flex min-h-screen flex-col items-center justify-center gap-6 bg-slate-950 px-6 text-slate-100">
      <div className="absolute top-4 right-6">
        <UserMenu />
      </div>

      <div className="text-center">
        <h1 className="text-4xl font-semibold tracking-tight">CodeAtlas</h1>
        <p className="mt-2 text-slate-400">AI-powered GitHub repository intelligence</p>
      </div>

      {health.isPending ? (
        <p
          role="status"
          className="rounded-full border border-slate-700 px-4 py-1.5 text-sm text-slate-400"
        >
          Checking API…
        </p>
      ) : null}

      {health.isSuccess ? (
        <p
          role="status"
          className="rounded-full border border-emerald-700 bg-emerald-950 px-4 py-1.5 text-sm text-emerald-300"
        >
          API online · v{health.data.version}
        </p>
      ) : null}

      {health.isError ? (
        <ErrorMessage
          title="The API is not responding"
          error={health.error}
          onRetry={() => void health.refetch()}
        />
      ) : null}
    </main>
  );
}
