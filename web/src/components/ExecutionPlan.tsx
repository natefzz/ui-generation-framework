import { executionPlanPage, type PlanSelection } from '../lib/executionPlan';

const stacks = { react: 'React', vanilla: 'HTML / CSS / JS' };
const modes = { direct: 'One-shot', openhands: 'OpenHands', 'claude-code': 'Claude Code' };
function statusTone(label: string) {
  if (label === 'Failed') return 'bg-red-50 text-red-700';
  if (label === 'Interrupted') return 'bg-amber-50 text-amber-700';
  if (
    [
      'Preparing',
      'Generating',
      'Collecting',
      'Validating',
      'Installing',
      'Building',
      'Capturing',
      'Running',
    ].includes(label)
  )
    return 'bg-blue-50 text-blue-700';
  return 'bg-zinc-100 text-zinc-500';
}

export function ExecutionPlan({
  selection,
  statuses = {},
}: {
  selection: PlanSelection;
  statuses?: Record<number, string>;
}) {
  const { rows } = executionPlanPage(selection, 0, 10000);
  const remainingRows = rows.filter((row) => statuses[row.sequence] !== 'Complete');
  return (
    <section
      className='flex h-[11.5rem] min-w-0 flex-col gap-2 self-start [overflow-anchor:none]'
      aria-labelledby='execution-plan-title'
    >
      <h3
        id='execution-plan-title'
        className='h-4 shrink-0 text-xs leading-4 font-medium whitespace-nowrap text-zinc-700'
      >
        Run queue
      </h3>
      <div
        tabIndex={0}
        className='h-40 min-h-0 overflow-auto overscroll-contain rounded-lg border border-zinc-200 bg-[linear-gradient(to_bottom,#fafafa_0_2rem,#fff_2rem_100%)] outline-none [scrollbar-gutter:stable] focus-visible:ring-1 focus-visible:ring-zinc-400'
      >
        <table className='w-full table-fixed text-left text-xs whitespace-nowrap'>
          <caption className='sr-only'>Planned generation runs</caption>
          <colgroup>
            <col className='w-[5%]' />
            <col className='w-[15%]' />
            <col className='w-[18%]' />
            <col className='w-[17%]' />
            <col className='w-[20%]' />
            <col className='w-[10%]' />
            <col className='w-[15%]' />
          </colgroup>
          <thead className='sticky top-0 bg-zinc-50 text-zinc-500 [&_th]:px-3 [&_th]:py-2 [&_th]:font-normal'>
            <tr>
              <th scope='col'>#</th>
              <th scope='col'>Task</th>
              <th scope='col'>Model</th>
              <th scope='col'>Output stack</th>
              <th scope='col'>Execution mode</th>
              <th scope='col'>Attempt</th>
              <th scope='col'>Status</th>
            </tr>
          </thead>
          <tbody className='divide-y divide-zinc-100 text-zinc-900 [&_td]:px-3 [&_td]:py-2'>
            {remainingRows.map((row) => (
              <tr key={row.sequence}>
                <td className='text-zinc-400 tabular-nums'>{row.sequence}</td>
                <td>{row.task}</td>
                <td>{row.model}</td>
                <td>{stacks[row.framework]}</td>
                <td>{modes[row.backend]}</td>
                <td className='tabular-nums'>{row.attempt}</td>
                <td>
                  <span
                    className={`inline-flex rounded-full px-2 py-0.5 text-[.625rem] ${statusTone(statuses[row.sequence] ?? 'Not started')}`}
                  >
                    {statuses[row.sequence] ?? 'Not started'}
                  </span>
                </td>
              </tr>
            ))}
            {!rows.length && (
              <tr>
                <td colSpan={7} className='text-zinc-500'>
                  Select at least one option in each group and valid attempts, up to 10,000 runs.
                </td>
              </tr>
            )}
            {rows.length > 0 && !remainingRows.length && (
              <tr>
                <td colSpan={7} className='text-zinc-500'>
                  All runs complete.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
