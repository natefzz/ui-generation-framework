import { useId, useState } from 'react';
import { LuMinus, LuPlus } from 'react-icons/lu';

export function NumberInput({
  label,
  name,
  min,
  max,
  value,
  defaultValue = min,
  onValueChange,
  disabled = false,
}: {
  label: string;
  name: string;
  min: number;
  max: number;
  value?: string;
  defaultValue?: number;
  onValueChange?: (value: string) => void;
  disabled?: boolean;
}) {
  const id = useId();
  const [localValue, setLocalValue] = useState(String(defaultValue));
  const inputValue = value ?? localValue;

  function update(nextValue: string) {
    if (value === undefined) setLocalValue(nextValue);
    onValueChange?.(nextValue);
  }

  function adjust(change: number) {
    const current = inputValue === '' ? min - change : Number(inputValue);
    update(String(Math.min(max, Math.max(min, Math.trunc(current) + change))));
  }

  return (
    <div className={`flex max-w-full flex-col gap-1.5 text-xs text-zinc-600 ${disabled ? 'opacity-45' : ''}`}>
      <label htmlFor={id}>{label}</label>
      <div className='flex h-8 w-28 max-w-full items-center gap-0.5 rounded-lg border border-zinc-200 bg-white px-1.5 shadow-xs focus-within:ring-1 focus-within:ring-zinc-400'>
        <input
          id={id}
          className='w-0 min-w-0 flex-1 border-0 bg-transparent pl-1 text-xs text-zinc-900 tabular-nums outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none'
          name={name}
          type='number'
          min={min}
          max={max}
          step='1'
          required
          disabled={disabled}
          value={inputValue}
          onChange={(event) => update(event.target.value)}
        />
        <button
          type='button'
          aria-label={`Decrease ${label.toLowerCase()}`}
          disabled={disabled || Number(inputValue) <= min}
          onClick={() => adjust(-1)}
          className='inline-flex size-6 shrink-0 items-center justify-center rounded text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent'
        >
          <LuMinus className='size-3.5' aria-hidden='true' />
        </button>
        <button
          type='button'
          aria-label={`Increase ${label.toLowerCase()}`}
          disabled={disabled || Number(inputValue) >= max}
          onClick={() => adjust(1)}
          className='inline-flex size-6 shrink-0 items-center justify-center rounded text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent'
        >
          <LuPlus className='size-3.5' aria-hidden='true' />
        </button>
      </div>
    </div>
  );
}
