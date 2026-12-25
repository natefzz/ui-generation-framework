import { useId, useState, type KeyboardEvent } from 'react';
import type { Catalog } from '../api/types';

type Task = Catalog['tasks'][number];

export function TaskDescriptions({ tasks }: { tasks: Task[] }) {
  const id = useId();
  const [activePath, setActivePath] = useState<string | null>(null);
  const activeIndex = Math.max(
    0,
    tasks.findIndex((task) => task.path === activePath),
  );
  const task = tasks[activeIndex];

  function onTabKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!tasks.length) return;
    const nextIndex =
      event.key === 'ArrowRight'
        ? (activeIndex + 1) % tasks.length
        : event.key === 'ArrowLeft'
          ? (activeIndex + tasks.length - 1) % tasks.length
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? tasks.length - 1
              : null;
    if (nextIndex === null) return;
    event.preventDefault();
    setActivePath(tasks[nextIndex].path);
    document.getElementById(`${id}-tab-${nextIndex}`)?.focus();
  }

  return (
    <section className='flex h-full min-h-0 min-w-0 flex-col' aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`} className='sr-only'>
        Task descriptions
      </h3>
      <div
        className='flex h-9 min-w-0 shrink-0 items-stretch gap-4 overflow-x-auto border-b border-zinc-200 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden'
        role='tablist'
        aria-label='All tasks'
        onKeyDown={onTabKeyDown}
      >
        {tasks.map((item, index) => (
          <button
            key={item.path}
            type='button'
            role='tab'
            id={`${id}-tab-${index}`}
            aria-selected={index === activeIndex}
            aria-controls={`${id}-panel`}
            tabIndex={index === activeIndex ? 0 : -1}
            title={item.id}
            onClick={() => setActivePath(item.path)}
            className='max-w-48 shrink-0 truncate border-b-2 border-transparent px-0.5 text-xs text-zinc-500 aria-selected:border-zinc-900 aria-selected:font-medium aria-selected:text-zinc-900'
          >
            {item.id}
          </button>
        ))}
      </div>
      <div
        key={task?.path ?? 'empty'}
        id={`${id}-panel`}
        role='tabpanel'
        aria-labelledby={task ? `${id}-tab-${activeIndex}` : undefined}
        aria-label={task ? undefined : 'Task description'}
        tabIndex={0}
        className='min-h-0 flex-1 overflow-y-auto overscroll-contain py-3 pr-2 text-sm leading-relaxed text-zinc-600 outline-none [overflow-wrap:anywhere] [scrollbar-gutter:stable] focus-visible:ring-1 focus-visible:ring-zinc-400'
      >
        {task ? (
          <p className='whitespace-pre-wrap'>{task.spec}</p>
        ) : (
          <p className='text-zinc-500'>Select a task to view its description.</p>
        )}
      </div>
    </section>
  );
}
