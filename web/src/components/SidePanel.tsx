import { useEffect, useId, useRef, type ReactNode } from 'react';
import { LuX } from 'react-icons/lu';

export function SidePanel({
  id,
  open,
  title,
  onClose,
  children,
}: {
  id: string;
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = ref.current;
    if (open && !dialog?.open) dialog?.showModal();
    if (!open && dialog?.open) dialog.close();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const root = document.documentElement;
    const wasLocked = root.classList.contains('overflow-hidden');
    root.classList.add('overflow-hidden');
    return () => {
      if (!wasLocked) root.classList.remove('overflow-hidden');
    };
  }, [open]);

  return (
    <dialog
      id={id}
      ref={ref}
      aria-labelledby={titleId}
      onCancel={onClose}
      onClose={onClose}
      onClick={(event) => {
        if (event.target !== event.currentTarget) return;
        const bounds = event.currentTarget.getBoundingClientRect();
        if (
          event.clientX < bounds.left ||
          event.clientX > bounds.right ||
          event.clientY < bounds.top ||
          event.clientY > bounds.bottom
        )
          onClose();
      }}
      className='fixed inset-y-0 right-0 left-auto m-0 h-dvh max-h-none w-full max-w-lg border-0 bg-white p-0 text-zinc-900 shadow-xl backdrop:bg-black/20'
    >
      <div className='flex h-full min-h-0 flex-col'>
        <header className='flex shrink-0 items-center justify-between gap-3 border-b border-zinc-200 px-5 py-4'>
          <h2 id={titleId} className='text-sm font-semibold'>
            {title}
          </h2>
          <button
            type='button'
            aria-label='Close task descriptions'
            onClick={onClose}
            className='inline-flex size-8 cursor-pointer items-center justify-center rounded-md text-zinc-500 hover:bg-zinc-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-zinc-500'
          >
            <LuX className='size-4' aria-hidden='true' />
          </button>
        </header>
        <div className='min-h-0 flex-1 p-5'>{children}</div>
      </div>
    </dialog>
  );
}
