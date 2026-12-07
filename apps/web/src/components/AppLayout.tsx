import { Link, Outlet } from 'react-router';
import { UserMenu } from '../features/auth/UserMenu';

/**
 * Frame shared by every signed-in page: the product name, the user menu, and the page.
 * `wide` gives the page the room that code needs.
 */
export function AppLayout({ wide = false }: { wide?: boolean }) {
  const width = wide ? 'max-w-[100rem]' : 'max-w-5xl';

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <header className="border-b border-slate-800">
        <div className={`mx-auto flex ${width} items-center justify-between gap-4 px-6 py-3`}>
          <Link
            to="/repos"
            className="text-lg font-semibold tracking-tight focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400"
          >
            CodeAtlas
          </Link>
          <UserMenu />
        </div>
      </header>
      <main className={`mx-auto ${width} px-6 py-8`}>
        <Outlet />
      </main>
    </div>
  );
}
