import { heatPumpHistory, totalPlugEnergyKwh } from './energy';
import { label } from './format';
import type { ProvisioningSummary } from './Provisioning';
import type { DashboardState } from './store';

export type NavPage = 'overview' | 'lights' | 'plugs' | 'heating' | 'schedules' | 'energy/plugs' | 'energy/heating' | 'provisioning';

function normalizeRoomKey(name: string): string {
  return label(name).trim().toLowerCase();
}

export function Overview({
  state,
  provisioning,
  onNavigate,
  onJumpRoom,
  onOpenLiveLog,
}: {
  state: DashboardState;
  provisioning: ProvisioningSummary | null;
  onNavigate: (page: NavPage) => void;
  onJumpRoom: (page: 'lights' | 'plugs' | 'heating', query: string) => void;
  onOpenLiveLog: () => void;
}) {
  const rooms = state.rooms;
  const plugs = state.plugs;
  const zones = state.heating;
  const valves = zones.flatMap(z => z.value.trvs);

  // Lights KPI
  const onRooms = rooms.filter(r => r.value.actual_value === 'on').length;
  const occupiedCount = rooms.filter(r => r.value.motion_active_sensors.length > 0).length;
  const motionRoomsCount = rooms.filter(r => r.value.motion_rules.length > 0).length;

  // Plugs KPI
  const onPlugs = plugs.filter(p => p.value.actual_value?.on === true).length;
  const livePlugWatts = plugs
    .filter(p => !p.value.exclude_from_totals && p.value.power_watts != null)
    .reduce((sum, p) => sum + (p.value.power_watts ?? 0), 0);
  const plugEnergyKwh = totalPlugEnergyKwh(plugs, state.plugHistories);
  const stalePlugs = plugs.filter(p => {
    const f = p.value.actual?.freshness ?? 'unknown';
    return f === 'stale' || f === 'unknown';
  }).length;

  // Heating & Heat Pump KPI
  const valveTemps = valves
    .map(v => v.remote_temperature?.aggregate_temperature ?? v.local_temperature)
    .filter((t): t is number => t != null);
  const tempRange = valveTemps.length === 0
    ? '—'
    : valveTemps.length === 1
      ? `${valveTemps[0]!.toFixed(1)}°C`
      : `${Math.min(...valveTemps).toFixed(1)}–${Math.max(...valveTemps).toFixed(1)}°C`;
  const activeRelays = zones.filter(z => z.value.relay_on).length;
  const boostingValves = valves.filter(v => v.boost !== null).length;
  const lowBattValves = valves.filter(v => v.battery !== null && v.battery < 20).length;
  const hpHist = state.heatingEnergy.data !== null ? heatPumpHistory(state.heatingEnergy.data) : null;
  const hpLiveWatts = state.heatPumpMeter?.power_watts ?? null;
  const hpKwh = hpHist?.consumed_energy_kwh ?? null;

  // Health & Provisioning KPI
  const provAttention = provisioning?.attention ?? 0;
  const totalAttention = provisioning !== null ? provAttention : stalePlugs + lowBattValves;

  // Top live power draw plugs (excluding sub-meters from total, but showing top consumers clearly)
  const topPlugs = [...plugs]
    .filter(p => !p.value.exclude_from_totals && (p.value.power_watts ?? 0) > 0)
    .sort((a, b) => (b.value.power_watts ?? 0) - (a.value.power_watts ?? 0))
    .slice(0, 6);
  const maxDraw = Math.max(10, topPlugs[0]?.value.power_watts ?? 10);

  // Cross-category room matrix
  interface RoomCell {
    key: string;
    display: string;
    lightCount: number;
    lightsOn: number;
    plugCount: number;
    plugWatts: number;
    valveTemp: number | null;
    valveTarget: number | null;
    hasHeating: boolean;
  }
  const matrixMap = new Map<string, RoomCell>();
  const ensureCell = (rawName: string): RoomCell => {
    const display = label(rawName);
    const key = normalizeRoomKey(rawName);
    let cell = matrixMap.get(key);
    if (cell === undefined) {
      cell = { key, display, lightCount: 0, lightsOn: 0, plugCount: 0, plugWatts: 0, valveTemp: null, valveTarget: null, hasHeating: false };
      matrixMap.set(key, cell);
    }
    return cell;
  };
  for (const r of rooms) {
    const cell = ensureCell(r.value.room);
    cell.lightCount += 1;
    if (r.value.actual_value === 'on') cell.lightsOn += 1;
  }
  for (const p of plugs) {
    if (p.value.room == null) continue;
    const cell = ensureCell(p.value.room);
    cell.plugCount += 1;
    if (!p.value.exclude_from_totals && p.value.power_watts != null) {
      cell.plugWatts += p.value.power_watts;
    }
  }
  for (const v of valves) {
    const cell = ensureCell(v.device);
    cell.hasHeating = true;
    const measured = v.remote_temperature?.aggregate_temperature ?? v.local_temperature;
    if (measured != null) cell.valveTemp = measured;
    const targetTemp = v.boost?.temperature ?? (v.target_value?.kind === 'setpoint' ? v.target_value.temperature : v.setpoint);
    if (targetTemp != null) cell.valveTarget = targetTemp;
  }
  const matrixRooms = [...matrixMap.values()].sort((a, b) => a.display.localeCompare(b.display));

  return <div className="overview-view">
    <div className="kpi-grid-4">
      <button type="button" className="kpi-card" onClick={() => onNavigate('lights')}>
        <div className="kpi-label">
          <span>Lights</span>
          <span className={`pill ${onRooms > 0 ? 'ok' : ''}`}>{onRooms > 0 ? `${onRooms} On` : 'All Off'}</span>
        </div>
        <div className="kpi-val">{onRooms} / {rooms.length}</div>
        <div className="kpi-sub">
          {state.lights.length} bulbs · {motionRoomsCount > 0 ? `${occupiedCount} motion active` : 'Manual & scheduled'}
        </div>
      </button>

      <button type="button" className="kpi-card" onClick={() => onNavigate('plugs')}>
        <div className="kpi-label">
          <span>Smart Plugs</span>
          <span className={`pill ${livePlugWatts > 0 ? 'ok' : ''}`}>Live {Math.round(livePlugWatts)} W</span>
        </div>
        <div className="kpi-val">{onPlugs} / {plugs.length} on</div>
        <div className="kpi-sub">
          {plugEnergyKwh === null ? '— kWh' : `${plugEnergyKwh.toFixed(2)} kWh`} last 24h · {stalePlugs} stale
        </div>
      </button>

      <button type="button" className="kpi-card" onClick={() => onNavigate('heating')}>
        <div className="kpi-label">
          <span>Heating &amp; Heat Pump</span>
          <span className={`pill ${activeRelays > 0 || boostingValves > 0 ? 'warn' : ''}`}>
            {activeRelays > 0 ? 'Heating' : boostingValves > 0 ? `${boostingValves} Boost` : 'Idle'}
          </span>
        </div>
        <div className="kpi-val">{tempRange}</div>
        <div className="kpi-sub">
          {activeRelays}/{zones.length} relays active
          {hpLiveWatts !== null && ` · HP ${Math.round(hpLiveWatts)} W`}
          {hpKwh !== null && ` · ${hpKwh.toFixed(2)} kWh`}
        </div>
      </button>

      <button type="button" className="kpi-card" onClick={() => onNavigate('provisioning')}>
        <div className="kpi-label">
          <span>Health &amp; Provisioning</span>
          <span className={`pill ${totalAttention > 0 ? 'warn' : 'ok'}`}>{totalAttention > 0 ? 'Attention' : 'Healthy'}</span>
        </div>
        <div className="kpi-val" style={totalAttention > 0 ? { color: 'var(--amber)' } : undefined}>
          {totalAttention > 0 ? `${totalAttention} ${totalAttention === 1 ? 'item' : 'items'}` : 'All clear'}
        </div>
        <div className="kpi-sub">
          {provisioning !== null ? `${provisioning.matched}/${provisioning.total} matched · ` : ''}
          {stalePlugs} stale plugs · {lowBattValves} low batt
        </div>
      </button>
    </div>

    <div className="grid-2 overview-mid">
      <section className="card" aria-label="Top live power draw">
        <div className="card-head">
          <div className="card-title">
            Top Live Power Draw <span className="pill ok">{Math.round(livePlugWatts)} W total</span>
          </div>
          <button type="button" className="button sm" onClick={() => onNavigate('energy/plugs')}>Energy breakdown →</button>
        </div>
        <div className="card-body">
          {topPlugs.length === 0 ? (
            <p className="muted-empty">No smart plugs currently reporting active power draw.</p>
          ) : topPlugs.map(p => {
            const watts = p.value.power_watts ?? 0;
            const pct = Math.max(2, Math.round((watts / maxDraw) * 100));
            const name = p.value.display_name ?? label(p.value.device);
            return <div className="bar-row" key={p.value.device}>
              <div className="bar-label" title={name}>
                <strong>{name}</strong>
                {p.value.room && <small>{label(p.value.room)}</small>}
              </div>
              <div className="bar-track"><div className="bar-fill" style={{ width: `${pct}%` }} /></div>
              <div className="mono bar-val">{watts.toFixed(1)} W</div>
            </div>;
          })}
        </div>
      </section>

      <section className="card" aria-label="Recent decisions and events">
        <div className="card-head">
          <div className="card-title">
            Recent Decisions &amp; Events <span className="pill blue">{state.recentEvents.length} live</span>
          </div>
          <button type="button" className="button sm" onClick={onOpenLiveLog}>Open live log →</button>
        </div>
        <div className="card-body overview-events">
          {state.recentEvents.length === 0 ? (
            <p className="muted-empty">Listening for live controller decisions and events…</p>
          ) : state.recentEvents.slice(0, 6).map(event => (
            <div className="overview-event-row" key={event.seq}>
              <div className="overview-event-main">
                <strong>{event.event_summary}</strong>
                {event.decisions[0] !== undefined && <small>{event.decisions[0]}</small>}
              </div>
              <time className="mono" dateTime={new Date(event.timestamp_epoch_ms).toISOString()}>
                {new Date(event.timestamp_epoch_ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })}
              </time>
            </div>
          ))}
        </div>
      </section>
    </div>

    <section className="card" aria-label="All rooms at a glance">
      <div className="card-head">
        <div className="card-title">All Rooms at a Glance (Lights · Plugs · Heating)</div>
        <span className="card-hint">Click any room to jump to controls</span>
      </div>
      <div className="card-body">
        {matrixRooms.length === 0 ? (
          <p className="muted-empty">No rooms reported yet.</p>
        ) : (
          <div className="room-matrix">
            {matrixRooms.map(cell => {
              const targetPage: 'lights' | 'plugs' | 'heating' = cell.lightCount > 0 ? 'lights' : cell.plugCount > 0 ? 'plugs' : 'heating';
              return <button type="button" className="rm-tile" key={cell.key} onClick={() => onJumpRoom(targetPage, cell.display)}>
                <div className="rm-head">
                  <span>{cell.display}</span>
                  {cell.lightCount > 0 && (
                    <span className={`pill ${cell.lightsOn > 0 ? 'ok' : ''}`}>
                      {cell.lightsOn}/{cell.lightCount} 💡
                    </span>
                  )}
                </div>
                <div className="rm-stats">
                  {cell.plugCount > 0 && <span>⚡ {cell.plugWatts >= 1 ? `${Math.round(cell.plugWatts)} W` : '0 W'}</span>}
                  {cell.hasHeating && (
                    <span>
                      🌡 {cell.valveTemp === null ? '—' : `${cell.valveTemp.toFixed(1)}°C`}
                      {cell.valveTarget !== null && ` → ${cell.valveTarget.toFixed(1)}°C`}
                    </span>
                  )}
                  {cell.plugCount === 0 && !cell.hasHeating && <span>Lights only</span>}
                </div>
              </button>;
            })}
          </div>
        )}
      </div>
    </section>
  </div>;
}
