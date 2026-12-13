import { useSyncExternalStore } from 'react';
import { HistoryChart } from './HistoryChart';
import { ValveBoostControls } from './ValveBoostControls';
import { ValveScheduleControls } from './ValveScheduleControls';
import { relayHistory } from './energy';
import { age, label, temperature, valveTarget } from './format';
import type { HeatingZone, Valve } from './protocol';
import type { DashboardClient, HistoryStatus, Timed } from './store';

function sectionId(name: string): string {
  return `section-${encodeURIComponent(name)}`;
}

function ValveCard({
  valve,
  receivedAt,
  live,
  history,
  retry,
  client,
  onOpenLog,
}: {
  valve: Valve;
  receivedAt: number;
  live: boolean;
  history: HistoryStatus | undefined;
  retry: () => void;
  client: DashboardClient;
  onOpenLog: (entity: string, title: string) => void;
}) {
  const state = useSyncExternalStore(client.subscribe, client.getSnapshot);
  const key = `valve:${valve.device}`;
  const status = state.commands.get(key);
  const busy = status !== undefined && status.state === 'pending';
  const name = label(valve.device);

  const remote = valve.remote_temperature;
  const hasRemoteTemp = remote !== null && remote.aggregate_temperature !== null;
  const controlTemp = hasRemoteTemp ? remote.aggregate_temperature : valve.local_temperature;
  const remoteSourceNames = remote !== null
    ? remote.sources.map(s => label(s.device)).join(', ')
    : '';

  const demandPct = valve.pi_heating_demand;
  const demandBarWidth = demandPct !== null ? Math.max(0, Math.min(100, demandPct))
    : valve.running_state === 'heat' ? 65 : 0;
  const freshness = valve.actual?.freshness ?? 'unknown';
  const phase = valve.target?.phase ?? 'unset';
  const owner = valve.target?.owner ?? '';
  const battTone = valve.battery === null ? '' : valve.battery < 20 ? 'bad' : valve.battery < 30 ? 'warn' : '';
  const boostMins = valve.boost !== null
    ? Math.max(1, Math.ceil(Math.max(0, valve.boost.remaining_ms - Math.max(0, Date.now() - receivedAt)) / 60_000))
    : null;

  return <article className={`dev-card valve-card ${valve.boost !== null || valve.running_state === 'heat' ? 'is-on' : ''} ${freshness === 'stale' ? 'is-stale' : ''}`} aria-label={name}>
    <div className="dev-top">
      <div className="dev-heading-col">
        <div className="dev-title">
          <span title={valve.device}>{name}</span>
          {valve.schedule_override && <span className="pill blue">Override</span>}
          {boostMins !== null && <span className="pill warn">🔥 Boost {boostMins}m</span>}
          {valve.inhibited && <span className="pill warn">Window hold</span>}
          {valve.forced && <span className="pill blue">Forced open</span>}
        </div>
        <div className="dev-meta">
          Schedule: {valve.schedule === '' ? 'None' : label(valve.schedule)}
          {' · '}
          <span className={freshness === 'stale' || freshness === 'unknown' ? 'meta-warn' : ''}>
            {!live ? 'Last known' : label(freshness)} · {age(valve.actual, receivedAt, Date.now())}
          </span>
        </div>
      </div>
      <span className={`pill ${battTone}`}>
        {valve.battery === null ? 'Batt —' : `🔋 ${valve.battery}%`}
      </span>
    </div>

    <div className="dev-body">
      <div className="valve-metrics">
        <div>
          <div className="vm-lbl">{hasRemoteTemp ? 'Control Temp' : 'Room Temp'}</div>
          <div className="vm-val vm-temp">{controlTemp === null ? '—' : `${controlTemp.toFixed(1)}°C`}</div>
          <div className="vm-sub">
            {hasRemoteTemp
              ? `${remoteSourceNames || label(remote.policy)}${valve.local_temperature !== null ? ` (TRV ${valve.local_temperature.toFixed(1)}°C)` : ''}`
              : 'TRV local sensor'}
          </div>
        </div>
        <div>
          <div className="vm-lbl">Target</div>
          <div className="vm-val">{valveTarget(valve.target_value)}</div>
          <div className="vm-sub">
            {valve.boost !== null
              ? 'Manual boost'
              : phase === 'unset'
                ? 'No target'
                : `${label(owner)} · ${label(phase)}`}
            {valve.setpoint !== null && ` · TRV ${temperature(valve.setpoint)}C`}
          </div>
        </div>
        <div>
          <div className="vm-lbl">Heat Demand</div>
          <div className="vm-val">
            {demandPct !== null ? `${demandPct}%` : label(valve.running_state)}
          </div>
          <div className="bar-track demand-track">
            <div className="bar-fill demand-fill" style={{ width: `${demandBarWidth}%` }} />
          </div>
        </div>
      </div>

      <ValveBoostControls
        device={valve.device}
        name={name}
        boost={valve.boost}
        receivedAt={receivedAt}
        disabled={!live || busy}
        command={command => client.command(key, command)}
      >
        <label className="inline-check">
          <input
            type="checkbox"
            role="switch"
            aria-label={`Heat demand from ${name}`}
            checked={valve.heat_demand_enabled}
            disabled={!live || busy}
            onChange={event => client.command(key, { kind: 'SetHeatDemandEnabled', device: valve.device, enabled: event.target.checked })}
          />
          <span>Call heat</span>
        </label>
      </ValveBoostControls>

      {!valve.heat_demand_enabled && (
        <p className="valve-notice">
          {valve.boost === null
            ? 'Demand from this valve is ignored. Schedule and flow-safety protection remain active.'
            : 'Boost temporarily enables demand from this valve. Suppression resumes when boost ends.'}
        </p>
      )}

      {(valve.inhibited || valve.forced) && (
        <p className="valve-notice">
          {valve.inhibited
            ? 'Open-window hold is active.'
            : valve.target_value != null && valve.target_value.kind === 'forced_open'
              ? `Valve held open: ${label(valve.target_value.reason)}.`
              : 'Valve held open by the controller.'}
        </p>
      )}

      {status !== undefined && (
        <p className={`command-feedback ${status.state}`} role={status.state === 'error' ? 'alert' : 'status'}>
          {status.message}
        </p>
      )}

      <div className="valve-chart-box">
        <div className="plug-chart-head">
          <span>LAST 24 HOURS</span>
          {history?.loading && <small>Updating…</small>}
        </div>
        {history?.data != null && <HistoryChart history={history.data} device={name} compact={true} />}
        {(history === undefined || (history.loading && history.data === null)) && (
          <div className="history-placeholder">{live ? 'Loading valve history…' : 'History is available when connected.'}</div>
        )}
        {history?.error != null && (
          <div className="history-error" role="status">
            <span>{history.error}</span>
            <button type="button" className="text-button" disabled={!live || history.loading} onClick={retry}>Try again</button>
          </div>
        )}
      </div>
    </div>

    <div className="dev-foot">
      <span className="dev-foot-muted">
        {hasRemoteTemp ? `Remote (${remote.policy}) + TRV` : 'TRV local sensor'}
      </span>
      <div className="dev-foot-actions">
        <ValveScheduleControls valve={valve} name={name} commandKey={key} disabled={!live || busy} send={(cmdKey, cmd) => client.command(cmdKey, cmd)} />
        <button type="button" className="button sm" onClick={() => onOpenLog(valve.device, `${name} TRV`)}>Log</button>
      </div>
    </div>

    <details className="card-details">
      <summary>
        <span>Schedule</span>
        <span className="details-summary-meta">
          {valve.schedule === '' ? 'None' : label(valve.schedule)}{valve.schedule_override ? ' · Override' : ''}
        </span>
      </summary>
      <div className="card-details-body">
        <p className="detail-muted">{valve.schedule_summary || 'No schedule configured.'}</p>
        <small className="device-id">{valve.device}</small>
      </div>
    </details>
  </article>;
}

export function HeatingView({
  zones,
  histories,
  live,
  search,
  onSearchChange,
  client,
  onOpenLog,
  onOpenSchedules,
}: {
  zones: Timed<HeatingZone>[];
  histories: ReadonlyMap<string, HistoryStatus>;
  live: boolean;
  search: string;
  onSearchChange: (value: string) => void;
  client: DashboardClient;
  onOpenLog: (entity: string, title: string) => void;
  onOpenSchedules: () => void;
}) {
  const state = useSyncExternalStore(client.subscribe, client.getSnapshot);
  const query = search.trim().toLowerCase();
  const matches = (...values: string[]) => query === '' || values.some(v => label(v).toLowerCase().includes(query) || v.toLowerCase().includes(query));

  const allValves = zones.flatMap(z => z.value.trvs);
  const temps = allValves
    .map(v => v.remote_temperature?.aggregate_temperature ?? v.local_temperature)
    .filter((t): t is number => t != null);
  const boosting = allValves.filter(v => v.boost !== null).length;
  const batteries = allValves.map(v => v.battery).filter((b): b is number => b !== null);
  const minBatt = batteries.length > 0 ? Math.min(...batteries) : null;

  const filteredZones = zones
    .map(zone => {
      const zoneMatches = matches(zone.value.name, zone.value.relay_device);
      const trvs = zoneMatches ? zone.value.trvs : zone.value.trvs.filter(v => matches(v.device));
      return { zone, trvs };
    })
    .filter(entry => entry.trvs.length > 0 || (query === '' && entry.zone.value.trvs.length === 0));

  const energyData = state.heatingEnergy.data;

  return <div className="heating-view">
    <div className="toolbar">
      <div className="search-wrap">
        <input
          className="search-input"
          type="search"
          aria-label="Search heating"
          placeholder="Find a zone or radiator valve…"
          value={search}
          onChange={event => onSearchChange(event.target.value)}
        />
        <span className="pill filter-count" aria-live="polite">
          {filteredZones.reduce((n, z) => n + z.trvs.length, 0)} of {allValves.length} valves
        </span>
      </div>

      <div className="toolbar-right">
        {temps.length > 0 && (
          <span className="pill">
            Range {Math.min(...temps).toFixed(1)}–{Math.max(...temps).toFixed(1)}°C
          </span>
        )}
        <span className={`pill ${boosting > 0 ? 'warn' : 'ok'}`}>
          {boosting > 0 ? `${boosting} Boost active` : 'All on Schedule'}
        </span>
        {minBatt !== null && (
          <span className={`pill ${minBatt < 20 ? 'bad' : minBatt < 30 ? 'warn' : 'ok'}`}>
            Min battery {minBatt}%
          </span>
        )}
        <a
          href="#schedules"
          className="schedules-link"
          onClick={event => { event.preventDefault(); onOpenSchedules(); }}
        >
          View all schedules →
        </a>
      </div>
    </div>

    <div className="heating-zones">
      {filteredZones.map(({ zone, trvs }) => {
        const value = zone.value;
        const timer = value.min_cycle_remaining_secs > 0
          ? { title: 'Min run', seconds: value.min_cycle_remaining_secs }
          : value.min_pause_remaining_secs > 0
            ? { title: 'Min pause', seconds: value.min_pause_remaining_secs }
            : null;
        const relay = energyData !== null ? relayHistory(energyData, value.name, value.relay_device) : null;
        const relayHours = relay?.on_ms != null ? `${(relay.on_ms / 3600_000).toFixed(2)}h ON 24h` : null;
        const freshness = value.actual?.freshness ?? 'unknown';
        const phase = value.target?.phase ?? 'unset';
        const owner = value.target?.owner ?? '';
        const targetLabel = value.target_value == null ? 'Unknown' : value.target_value === 'heating' ? 'Heating' : 'Off';
        const actualLabel = !value.relay_state_known ? 'Unknown' : value.relay_on ? 'On' : 'Off';

        return <section className="heating-zone" id={sectionId(value.name)} aria-label={label(value.name)} key={value.name}>
          <div className="zone-header">
            <div>
              <div className="zone-head-title">
                <h2>{label(value.name)}</h2>
                <span className={`pill ${value.relay_on || value.target_value === 'heating' ? 'warn' : ''}`}>
                  {value.relay_on ? 'Relay On' : value.target_value === 'heating' ? 'Demand' : 'Relay Off'}
                </span>
                {timer !== null && (
                  <span className="pill warn">
                    {timer.title} · {Math.max(0, Math.ceil(timer.seconds - (Date.now() - zone.receivedAt) / 1000))}s
                  </span>
                )}
              </div>
              <div className="zone-subtitle">
                <span>{label(value.relay_device)} · {value.trvs.length} {value.trvs.length === 1 ? 'valve' : 'valves'}</span>
                {' · '}
                <span className={freshness === 'stale' || freshness === 'unknown' ? 'meta-warn' : ''}>
                  {!live ? 'Last known' : label(freshness)} ({age(value.actual, zone.receivedAt, Date.now())})
                </span>
                {relayHours !== null && <> · {relayHours}</>}
              </div>
            </div>
            <div className="zone-metrics-right">
              <div>
                <div className="vm-lbl">Relay Target / Actual</div>
                <div className="zone-metric-val">
                  {targetLabel} / {actualLabel}
                </div>
                <div className="vm-sub">{phase === 'unset' ? 'No target' : `${label(owner)} · ${label(phase)}`}</div>
              </div>
              <div>
                <div className="vm-lbl">Wall Thermostat</div>
                <div className="zone-metric-temp">{value.relay_temperature === null ? '—' : `${value.relay_temperature.toFixed(1)}°C`}</div>
              </div>
              <button type="button" className="button sm" onClick={() => onOpenLog(value.name, `${label(value.name)} Zone`)}>Log</button>
            </div>
          </div>
          <div className="grid-valves">
            {trvs.map(valve => (
              <ValveCard key={valve.device} valve={valve} receivedAt={zone.receivedAt} live={live}
                history={histories.get(valve.device)} retry={() => client.loadHistory(valve.device)}
                client={client} onOpenLog={onOpenLog} />
            ))}
          </div>
        </section>;
      })}
    </div>

    {filteredZones.length === 0 && (
      <div className="card">
        <div className="card-body empty-card">
          <p>{zones.length === 0 ? 'No heating zones configured.' : 'No heating zones or valves match your search.'}</p>
          {query !== '' && <button type="button" className="button sm" onClick={() => onSearchChange('')}>Clear search</button>}
        </div>
      </div>
    )}
  </div>;
}
