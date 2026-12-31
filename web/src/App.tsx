import { lazy, Suspense } from 'react';
import { Link, useLocation } from 'wouter';
import { LuArrowLeft, LuBookOpen, LuLayoutDashboard } from 'react-icons/lu';

const showcase = import.meta.env.MODE === 'showcase' || import.meta.env.VITE_SHOWCASE === '1';
const Samples = lazy(() => import('./pages/Samples'));
const Workbench = showcase
  ? null
  : lazy(() => import('./pages/Workbench').then((module) => ({ default: module.Workbench })));
const Guide = lazy(() =>
  import('./components/ViewerGuide').then((module) => ({ default: module.ViewerGuide })),
);

export default function App() {
  const [location] = useLocation();
  const trace = location === '/' || (!showcase && ['/trace', '/samples'].includes(location));
  const guide = location === '/guide';
  const workbench =
    Workbench !== null &&
    (location === '/workbench' ||
      location === '/workbench/runs' ||
      location.startsWith('/workbench/runs/') ||
      location.startsWith('/runs/'));
  const navigation = (
    <nav
      className='absolute top-6 right-6 z-50 flex shrink-0 flex-wrap justify-end gap-2 max-[800px]:static max-[800px]:px-4 max-[800px]:pt-4 max-[800px]:pb-2'
      aria-label='Page navigation'
    >
      {!trace && (
        <Link
          href='/'
          className='inline-flex w-32 items-center justify-center gap-1.5 rounded-md border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-700 hover:border-zinc-300 hover:bg-zinc-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-zinc-500'
        >
          <LuArrowLeft aria-hidden='true' />
          Back to trace
        </Link>
      )}
      {!showcase && !workbench && (
        <Link
          href='/workbench'
          className='inline-flex w-32 items-center justify-center gap-1.5 rounded-md border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-700 hover:border-zinc-300 hover:bg-zinc-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-zinc-500'
        >
          <LuLayoutDashboard aria-hidden='true' />
          Workbench
        </Link>
      )}
      {!guide && (
        <Link
          href='/guide'
          className='inline-flex w-32 items-center justify-center gap-1.5 rounded-md border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-700 hover:border-zinc-300 hover:bg-zinc-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-zinc-500'
        >
          <LuBookOpen aria-hidden='true' />
          Field guide
        </Link>
      )}
    </nav>
  );

  return (
    <div
      className={
        trace
          ? 'relative flex h-dvh min-h-0 flex-col overflow-hidden'
          : workbench
            ? 'relative min-[800px]:flex min-[800px]:h-dvh min-[800px]:flex-col min-[800px]:overflow-hidden'
            : 'relative min-h-dvh'
      }
    >
      {!trace && !workbench && navigation}
      <Suspense fallback={<p className='p-6 text-sm text-zinc-500'>Loading…</p>}>
        {trace ? (
          <Samples navigation={navigation} />
        ) : guide ? (
          <main className='pt-16 max-[800px]:pt-0 mx-auto max-w-[1600px]'>
            <Guide />
          </main>
        ) : workbench && Workbench ? (
          <Workbench navigation={navigation} />
        ) : (
          <p className='p-6 pt-20'>
            Page not found.<Link href='/'>Return Trace</Link>
          </p>
        )}
      </Suspense>
    </div>
  );
}
