import { Link } from 'react-router';

export function NotFoundPage() {
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-4 bg-slate-950 px-6 text-slate-100">
      <h1 className="text-2xl font-semibold">Page not found</h1>
      <Link to="/" className="text-sky-400 underline underline-offset-4 hover:text-sky-300">
        Back to home
      </Link>
    </main>
  );
}
