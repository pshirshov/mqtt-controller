import { useState } from 'react';
import { AlignedHeatingChart, HistoryChart, PowerHistoryChart, RelayHistoryChart } from './HistoryChart';
import { duration, label } from './format';
import { heatPumpHistory, relayHistory, relayTotals, totalPlugEnergyKwh } from './energy';
import type { HeatingZone, Plug } from './protocol';
import { DashboardClient, type DashboardState, type HistoryStatus, type Timed } from './store';

function HistoryContents<T>({ status, live, retry, children }: {
  status: HistoryStatus<T> | undefined; live: boolean; retry: () => void; children: (data: T) => React.ReactNode;
}) {
  return <>{status !== undefined && status.data !== null && children(status.data)}
    {(status === undefined || status.data === null) && <p className="chart-empty">{live ? 'Awaiting history…' : 'History is available when connected.'}</p>}
    {status !== undefined && status.error !== null && <div className="history-error" role="status">{status.error}<button type="button" className="text-button" disabled={!live || status.loading} onClick={retry}>Try again</button></div>}
  </>;
}

const runtime = (value: number | null): string => value === null ? '—' : `${(value / 3600_000).toFixed(2)} h`;
const consumption = (value: number | null): string => value === null ? '—' : `${value.toFixed(2)} kWh`;
const IDLE_THRESHOLD_KWH = 0.05;

export function EnergyPlugs({ state, plugs, client }: { state: DashboardState; plugs: Timed<Plug>[]; client: DashboardClient }) {
  const [hideIdle, setHideIdle] = useState(true);

  const totalKwh = totalPlugEnergyKwh(state.plugs, state.plugHistories);
  const includedPlugs = state.plugs.filter(p => !p.value.exclude_from_totals);
  const liveLoadWatts = includedPlugs.reduce((sum, p) => sum + (p.value.power_watts ?? 0), 0);
  const drawingCount = includedPlugs.filter(p => (p.value.power_watts ?? 0) > 5).length;

  // Room breakdown (excluding double-counted sub-meters, matching totalPlugEnergyKwh)
  const roomNames = [...new Set(state.plugs.map(plug => plug.value.room ?? 'unassigned'))];
  const roomBreakdown = roomNames
    .map(room => {
      const members = state.plugs.filter(plug => (plug.value.room ?? 'unassigned') === room);
      const kwh = totalPlugEnergyKwh(members, state.plugHistories);
      return { room, kwh };
    })
    .filter((entry): entry is { room: string; kwh: number } => entry.kwh !== null && entry.kwh > 0)
    .sort((a, b) => b.kwh - a.kwh);
  const topRoom = roomBreakdown[0] ?? null;
  const topRoomPct = topRoom !== null && totalKwh !== null && totalKwh > 0
    ? Math.round((topRoom.kwh / totalKwh) * 100) : null;

  const rankedPlugs = [...includedPlugs]
    .map(plug => ({
      plug,
      kwh: state.plugHistories.get(plug.value.device)?.data?.estimated_energy_kwh ?? null,
    }))
    .filter((entry): entry is { plug: Timed<Plug>; kwh: number } => entry.kwh !== null)
    .sort((a, b) => b.kwh - a.kwh);
  const topPlug = rankedPlugs[0] ?? null;

  const isIdle = (plug: Timed<Plug>): boolean => {
    const kwh = state.plugHistories.get(plug.value.device)?.data?.estimated_energy_kwh;
    return kwh !== null && kwh !== undefined && kwh < IDLE_THRESHOLD_KWH;
  };
  const hiddenIdleCount = plugs.filter(isIdle).length;
  const visiblePlugs = [...plugs]
    .filter(plug => !hideIdle || !isIdle(plug))
    .sort((a, b) => {
      const ak = state.plugHistories.get(a.value.device)?.data?.estimated_energy_kwh ?? -1;
      const bk = state.plugHistories.get(b.value.device)?.data?.estimated_energy_kwh ?? -1;
      return bk - ak;
    });

  return <div className="energy-sections">
    <div className="kpi-grid-4">
      <div className="kpi-card kpi-static">
        <div className="kpi-label"><span>Total 24h Energy</span></div>
        <div className="kpi-val">{consumption(totalKwh)}</div>
        <div className="kpi-sub">Excludes double-counted sub-plugs</div>
      </div>
      <div className="kpi-card kpi-static">
        <div className="kpi-label"><span>Live Plug Load</span></div>
        <div className="kpi-val">{Math.round(liveLoadWatts)} W</div>
        <div className="kpi-sub">{drawingCount} {drawingCount === 1 ? 'plug' : 'plugs'} actively drawing &gt;5 W</div>
      </div>
      <div className="kpi-card kpi-static">
        <div className="kpi-label"><span>Top Room</span></div>
        <div className="kpi-val">
          {topRoom === null ? '—' : `${label(topRoom.room)}${topRoomPct !== null ? ` · ${topRoomPct}%` : ''}`}
        </div>
        <div className="kpi-sub">{topRoom === null ? 'Awaiting 24h estimates' : `${topRoom.kwh.toFixed(2)} kWh last 24h`}</div>
      </div>
      <div className="kpi-card kpi-static">
        <div className="kpi-label"><span>Top Plug</span></div>
        <div className="kpi-val">{topPlug === null ? '—' : consumption(topPlug.kwh)}</div>
        <div className="kpi-sub">
          {topPlug === null ? 'Awaiting 24h estimates'
            : `${topPlug.plug.value.display_name ?? label(topPlug.plug.value.device)}${topPlug.plug.value.power_watts != null ? ` (${topPlug.plug.value.power_watts.toFixed(1)} W now)` : ''}`}
        </div>
      </div>
    </div>

    <section className="card" aria-label="24h energy breakdown by room">
      <div className="card-head">
        <div className="card-title">24h Energy Breakdown by Room</div>
        <label className="inline-check">
          <input type="checkbox" checked={hideIdle} onChange={event => setHideIdle(event.target.checked)} />
          Hide idle plugs (&lt; {IDLE_THRESHOLD_KWH} kWh){hiddenIdleCount > 0 ? ` (${hiddenIdleCount})` : ''}
        </label>
      </div>
      <div className="card-body">
        {roomBreakdown.length === 0 ? (
          <p className="muted-empty">No room energy breakdown available yet.</p>
        ) : roomBreakdown.map(entry => {
          const pct = totalKwh !== null && totalKwh > 0 ? Math.max(2, Math.round((entry.kwh / totalKwh) * 100)) : 0;
          return <div className="bar-row" key={entry.room} id={`section-${encodeURIComponent(entry.room)}`}>
            <div className="bar-label"><strong>{label(entry.room)}</strong></div>
            <div className="bar-track"><div className="bar-fill" style={{ width: `${pct}%` }} /></div>
            <div className="mono bar-val">{entry.kwh.toFixed(2)} kWh</div>
          </div>;
        })}
      </div>
    </section>

    <div className="grid-2">
      {visiblePlugs.map(plug => {
        const value = plug.value;
        const name = value.display_name ?? label(value.device);
        const room = value.room ?? 'unassigned';
        const status = state.plugHistories.get(value.device);
        const data = status === undefined ? null : status.data;
        return <article className="card energy-chart-row" key={value.device} aria-label={name}>
          <div className="card-head">
            <div className="card-title">
              <span>{name}</span>
              <span className="pill">{label(room)}</span>
              {value.exclude_from_totals && <span className="pill" title="Excluded from energy totals to prevent double-counting">Sub-meter</span>}
            </div>
            <span className="mono energy-kwh-badge">{consumption(data === null ? null : data.estimated_energy_kwh)}</span>
          </div>
          <div className="card-body compact-card-body">
            <p className="energy-coverage">
              {value.exclude_from_totals ? 'Excluded from totals · ' : ''}
              {data === null || data.estimated_energy_kwh === null ? 'Insufficient data' : `${duration(data.energy_observed_ms)} covered`}
            </p>
            <HistoryContents status={status} live={state.ready} retry={() => client.loadPlugPowerHistory(value.device)}>
              {history => <PowerHistoryChart history={history} device={name} compact={true} />}
            </HistoryContents>
          </div>
        </article>;
      })}
    </div>
    {visiblePlugs.length === 0 && plugs.length > 0 && (
      <div className="card"><div className="card-body muted-empty">
        All matching plugs used under {IDLE_THRESHOLD_KWH} kWh in the last 24h.{' '}
        <button type="button" className="text-button" onClick={() => setHideIdle(false)}>Show idle plugs</button>
      </div></div>
    )}
  </div>;
}

export function EnergyHeating({ state, zones, query, client }: { state: DashboardState; zones: Timed<HeatingZone>[]; query: string; client: DashboardClient }) {
  const history = state.heatingEnergy.data;
  const relayEntries = history === null ? [] : state.heating.map(zone => ({
    zone: zone.value.name,
    device: zone.value.relay_device,
    history: relayHistory(history, zone.value.name, zone.value.relay_device),
  }));
  const totals = relayTotals(relayEntries.map(entry => entry.history));
  const pump = history === null ? null : heatPumpHistory(history);
  const hpLiveWatts = state.heatPumpMeter?.power_watts ?? null;
  const showPump = query === '' || 'heat pump'.includes(query) || (pump !== null && pump.device.includes(query));

  return <div className="energy-sections">
    <div className="kpi-grid-4">
      <div className="kpi-card kpi-static">
        <div className="kpi-label"><span>Heat Pump · 24h</span></div>
        <div className="kpi-val">{consumption(pump === null ? null : pump.consumed_energy_kwh)}</div>
        <div className="kpi-sub">
          Measured energy counter{hpLiveWatts !== null ? ` · Live ${Math.round(hpLiveWatts)} W` : ''}
        </div>
      </div>
      <div className="kpi-card kpi-static">
        <div className="kpi-label"><span>Any Relay ON</span></div>
        <div className="kpi-val">{runtime(totals.any_on_ms)}</div>
        <div className="kpi-sub">Elapsed with ≥1 zone calling heat</div>
      </div>
      {state.heating.length > 0 ? state.heating.slice(0, 2).map(zone => {
        const entry = relayEntries.find(item => item.zone === zone.value.name);
        const onMs = entry?.history.on_ms ?? null;
        const share = totals.summed_ms && onMs != null && totals.summed_ms > 0
          ? Math.round((onMs / totals.summed_ms) * 100) : null;
        return <div className="kpi-card kpi-static" key={zone.value.name}>
          <div className="kpi-label"><span>{label(zone.value.name)} Relay</span></div>
          <div className="kpi-val">{runtime(onMs)}</div>
          <div className="kpi-sub">{label(zone.value.relay_device)}{share !== null ? ` · ${share}% of demand` : ''}</div>
        </div>;
      }) : (
        <div className="kpi-card kpi-static">
          <div className="kpi-label"><span>Zone Relay-Hours</span></div>
          <div className="kpi-val">{runtime(totals.summed_ms)}</div>
          <div className="kpi-sub">Sum across heating zones</div>
        </div>
      )}
    </div>

    {state.heatingEnergy.error !== null && (
      <div className="history-error" role="status">
        {state.heatingEnergy.error}
        <button type="button" className="text-button" disabled={!state.ready || state.heatingEnergy.loading} onClick={() => client.loadHeatingEnergy()}>Try again</button>
      </div>
    )}

    {showPump && (
      <section className="card energy-section" aria-label="Heat pump" id="section-heat-pump">
        <div className="card-head">
          <div>
            <div className="card-title">Aligned Heat Pump Power &amp; Zone Relay Swimlanes (Last 24h)</div>
            <div className="card-hint">Shared timeline correlates heat-pump electrical draw directly with zone relay calls</div>
          </div>
          {pump !== null && pump.observed_ms > 0 && <span className="pill ok">{duration(pump.observed_ms)} covered</span>}
        </div>
        <div className="card-body">
          {history === null ? (
            <p className="chart-empty">{state.ready ? 'Loading heating energy history…' : 'History is available when connected.'}</p>
          ) : (
            <>
              <AlignedHeatingChart history={history} pump={pump} relays={relayEntries} />
              {pump !== null && pump.resets > 0 && (
                <p className="energy-coverage">{pump.resets} counter reset(s); reset intervals excluded.</p>
              )}
              <p className="energy-coverage">Recorded intervals only. Unknown, stale and missing relay intervals are excluded.</p>
            </>
          )}
        </div>
      </section>
    )}

    {zones.map(zone => {
      const relay = history === null ? null : relayHistory(history, zone.value.name, zone.value.relay_device);
      return <section className="energy-section" key={zone.value.name} aria-label={label(zone.value.name)} id={`section-${encodeURIComponent(zone.value.name)}`}>
        <div className="cluster-head">
          <div className="cluster-title">
            {label(zone.value.name)}
            <span className="pill">{runtime(relay === null ? null : relay.on_ms)} relay ON</span>
          </div>
          <span className="card-hint">{label(zone.value.relay_device)}</span>
        </div>
        <div className="grid-2">
          {zone.value.trvs.map(valve => (
            <article className="card energy-chart-row" key={valve.device} aria-label={label(valve.device)}>
              <div className="card-head">
                <div className="card-title">
                  <span>{label(valve.device)}</span>
                  {!valve.heat_demand_enabled && <span className="pill warn">Demand suppressed</span>}
                </div>
                <span className="pill">{valve.battery === null ? 'Batt —' : `🔋 ${valve.battery}%`}</span>
              </div>
              <div className="card-body compact-card-body">
                <HistoryContents status={state.histories.get(valve.device)} live={state.ready} retry={() => client.loadHistory(valve.device)}>
                  {valveHist => <HistoryChart history={valveHist} device={label(valve.device)} compact={true} />}
                </HistoryContents>
              </div>
            </article>
          ))}
        </div>
        {relay !== null && (
          <details className="relay-detail-disclosure">
            <summary>{label(zone.value.relay_device)} · Detailed relay chart &amp; table ({relay.observed_ms === 0 ? 'Insufficient data' : `${duration(relay.observed_ms)} covered`})</summary>
            <div className="card-body compact-card-body">
              <RelayHistoryChart history={relay} device={label(zone.value.name)} />
            </div>
          </details>
        )}
      </section>;
    })}
  </div>;
}
