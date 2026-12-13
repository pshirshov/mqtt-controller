import { useEffect, useState, type ReactNode } from 'react';
import type { ControlCommand, Valve } from './protocol';

const BOOST_DURATIONS = [
  { minutes: 30, label: '30m' }, { minutes: 60, label: '1h' }, { minutes: 90, label: '1h 30m' },
  { minutes: 120, label: '2h' }, { minutes: 180, label: '3h' }, { minutes: 240, label: '4h' }, { minutes: 360, label: '6h' },
] as const;
const DEFAULT_BOOST_TARGET = 22;
const MIN_BOOST_TARGET = 5;
const MAX_BOOST_TARGET = 30;
const BOOST_STEP = 0.5;
const MILLIS_PER_MINUTE = 60_000;

function clampTarget(value: number): number {
  return Math.max(MIN_BOOST_TARGET, Math.min(MAX_BOOST_TARGET, Math.round(value * 2) / 2));
}

export function ValveBoostControls({ device, name, boost, receivedAt, disabled, command, children }: {
  device: string; name: string; boost: Valve['boost']; receivedAt: number; disabled: boolean;
  command: (command: ControlCommand) => void; children?: ReactNode;
}) {
  const [minutes, setMinutes] = useState<number>(BOOST_DURATIONS[0].minutes);
  const [preTarget, setPreTarget] = useState<number>(DEFAULT_BOOST_TARGET);
  const [draft, setDraft] = useState(String(boost === null ? DEFAULT_BOOST_TARGET : boost.temperature));
  const [now, setNow] = useState(Date.now);
  const target = boost === null ? preTarget : boost.temperature;
  const active = boost !== null;
  useEffect(() => { setDraft(String(target)); }, [target, disabled, active]);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);

  const save = (input: HTMLInputElement) => {
    if (disabled || boost === null) return;
    if (!input.reportValidity()) return;
    const temperature = input.valueAsNumber;
    if (temperature !== boost.temperature) {
      command({ kind: 'SetValveBoostTarget', device, temperature });
    }
  };
  const stepActive = (delta: number) => {
    if (disabled || boost === null) return;
    const next = clampTarget(boost.temperature + delta);
    if (next !== boost.temperature) {
      setDraft(String(next));
      command({ kind: 'SetValveBoostTarget', device, temperature: next });
    }
  };
  const remainingMinutes = boost === null ? 0
    : Math.ceil(Math.max(0, boost.remaining_ms - Math.max(0, now - receivedAt)) / MILLIS_PER_MINUTE);
  const hours = Math.floor(remainingMinutes / 60);
  const remaining = hours > 0 ? `${hours}h${remainingMinutes % 60 === 0 ? '' : ` ${remainingMinutes % 60}m`}` : `${remainingMinutes}m`;

  return <div className="valve-boost">
    {boost === null ? <div className="boost-controls">
      <div className="stepper" role="group" aria-label={`Boost temperature for ${name}`}>
        <button type="button" disabled={disabled || preTarget <= MIN_BOOST_TARGET} aria-label={`Decrease boost temperature for ${name}`}
          onClick={() => setPreTarget(v => clampTarget(v - BOOST_STEP))}>−</button>
        <span aria-live="polite">{preTarget.toFixed(1)}°C</span>
        <button type="button" disabled={disabled || preTarget >= MAX_BOOST_TARGET} aria-label={`Increase boost temperature for ${name}`}
          onClick={() => setPreTarget(v => clampTarget(v + BOOST_STEP))}>+</button>
      </div>
      <select className="select-sm" aria-label={`Boost duration for ${name}`} value={minutes} disabled={disabled} onChange={event => setMinutes(Number(event.target.value))}>
        {BOOST_DURATIONS.map(duration => <option key={duration.minutes} value={duration.minutes}>{duration.label}</option>)}
      </select>
      <button type="button" className="button primary sm" aria-label={`Boost ${name}`} disabled={disabled}
        onClick={() => command({ kind: 'StartValveBoost', device, duration_minutes: minutes, temperature: preTarget })}>Boost</button>
      {children !== undefined && <span className="boost-extra">{children}</span>}
    </div> : <>
      <div className="boost-controls">
        <div className="stepper stepper-active" role="group" aria-label={`Adjust active boost for ${name}`}>
          <button type="button" disabled={disabled || boost.temperature <= MIN_BOOST_TARGET} aria-label={`Decrease active boost for ${name}`}
            onPointerDown={event => event.preventDefault()} onClick={() => stepActive(-BOOST_STEP)}>−</button>
          <input type="number" aria-label={`Boost target for ${name}`} value={draft}
            min={MIN_BOOST_TARGET} max={MAX_BOOST_TARGET} step={BOOST_STEP} required disabled={disabled}
            onChange={event => setDraft(event.target.value)}
            onBlur={event => save(event.currentTarget)}
            onKeyDown={event => {
              if (event.key === 'Enter') { event.preventDefault(); save(event.currentTarget); }
              if (event.key === 'Escape') setDraft(String(target));
            }} />
          <span className="stepper-unit">°C</span>
          <button type="button" disabled={disabled || boost.temperature >= MAX_BOOST_TARGET} aria-label={`Increase active boost for ${name}`}
            onPointerDown={event => event.preventDefault()} onClick={() => stepActive(BOOST_STEP)}>+</button>
        </div>
        <button type="button" className="button warn sm" aria-label={`Cancel boost for ${name}`} disabled={disabled}
          onPointerDown={event => event.preventDefault()}
          onClick={() => command({ kind: 'CancelValveBoost', device })}>Cancel boost</button>
        {children !== undefined && <span className="boost-extra">{children}</span>}
      </div>
      <p className="boost-status" role="status">Boost · {remainingMinutes > 0 ? `${remaining} remaining` : 'Awaiting controller expiry'}{disabled ? ' · Controls unavailable' : ''}</p>
    </>}
  </div>;
}
