import { useState } from 'react';
import { describeAction } from './AutomationRows';
import { MiniSparkline, PowerHistoryChart } from './HistoryChart';
import { PlugScheduleControls } from './PlugScheduleControls';
import { totalPlugEnergyKwh } from './energy';
import { age, duration, label } from './format';
import type { KillSwitchRule, Plug, PlugPowerHistory } from './protocol';
import type { CommandStatus, DashboardClient, HistoryStatus, Timed } from './store';

type PlugsFilter = 'all' | 'on' | 'drawing' | 'stale';
type PlugsSort = 'room' | 'watts' | 'kwh';

function plugRoom(plug: Timed<Plug>): string {
  return plug.value.room ?? 'unassigned';
}

function sectionId(name: string): string {
  return `section-${encodeURIComponent(name)}`;
}

function isPlugStale(plug: Plug): boolean {
  const sf = plug.actual?.freshness ?? 'unknown';
  const pf = plug.power_actual?.freshness;
  return sf === 'stale' || sf === 'unknown' || pf === 'stale';
}

function cardStatuses(commands: ReadonlyMap<string, CommandStatus>, key: string): [string, CommandStatus][] {
  return [...commands].filter(([name]) => name === key || name.startsWith(`${key}/`));
}

function formatKillSwitchPill(rule: KillSwitchRule, receivedAt: number, now: number): { text: string; tone: 'warn' | 'blue' | '' } {
  const holdoff = duration(rule.holdoff_secs * 1000);
  if (rule.state === 'idle' && rule.idle_since_ago_ms != null) {
    const elapsed = duration(rule.idle_since_ago_ms + Math.max(0, now - receivedAt));
    return { text: `Idle ${elapsed} / ${holdoff}`, tone: 'warn' };
  }
  if (rule.state === 'armed') {
    return { text: `Armed (<${rule.threshold_watts}W · ${holdoff})`, tone: 'blue' };
  }
  return { text: `${label(rule.state)} (<${rule.threshold_watts}W · ${holdoff})`, tone: '' };
}

function PlugCard({
  plug,
  live,
  history,
  statuses,
  expanded,
  onToggleChart,
  client,
  onOpenLog,
}: {
  plug: Timed<Plug>;
  live: boolean;
  history: HistoryStatus<PlugPowerHistory> | undefined;
  statuses: [string, CommandStatus][];
  expanded: boolean;
  onToggleChart: () => void;
  client: DashboardClient;
  onOpenLog: (entity: string, title: string) => void;
}) {
  const value = plug.value;
  const name = value.display_name ?? label(value.device);
  const actual = value.actual_value;
  const isOn = actual?.on === true;
  const unknown = actual == null;
  const key = `plug:${value.device}`;
  const busy = statuses.some(([, status]) => status.state === 'pending');
  const power = value.power_watts;
  const energy = history?.data ?? null;
  const estimatedKwh = energy?.estimated_energy_kwh ?? null;
  const now = Date.now();
  const stateFreshness = value.actual?.freshness ?? 'unknown';
  const powerFreshness = value.power_actual?.freshness ?? 'unknown';
  const stateAge = age(value.actual, plug.receivedAt, now);
  const powerAge = age(value.power_actual, plug.receivedAt, now);
  const sharedFreshness = stateFreshness === powerFreshness && stateAge === powerAge;
  const stale = isPlugStale(value);
  const phase = value.target?.phase ?? 'unset';
  const owner = value.target?.owner ?? '';
  const mismatched = (value.target_value === 'on' && actual?.on === false)
    || (value.target_value === 'off' && actual?.on === true);
  const showTassDiff = busy || phase === 'pending' || phase === 'commanded' || phase === 'stale' || mismatched;

  // Pick the most informative kill-switch rule for the card face
  const primaryRule = value.kill_switch_rules.find(r => r.state === 'idle')
    ?? value.kill_switch_rules.find(r => r.state === 'armed')
    ?? value.kill_switch_rules[0]
    ?? null;

  return <article className={`dev-card plug-card ${isOn ? 'is-on' : ''} ${stale ? 'is-stale' : ''}`} aria-label={name}>
    <div className="dev-top">
      <div className="dev-heading-col">
        <div className="dev-title">
          <span>{name}</span>
          {value.exclude_from_totals && (
            <span className="pill" title="Excluded from energy totals to prevent double-counting">Sub-meter</span>
          )}
        </div>
        <div className="dev-meta">
          <span>{label(plugRoom(plug))}</span>
          {' · '}
          <span className={stateFreshness === 'stale' || stateFreshness === 'unknown' ? 'meta-warn' : ''}>
            {!live ? 'Last known' : label(stateFreshness)} · {stateAge}
          </span>
          {!sharedFreshness && value.power_actual !== null && (
            <span className={powerFreshness === 'stale' || powerFreshness === 'unknown' ? 'meta-warn' : ''}>
              {' · '}Meter {label(powerFreshness)} ({powerAge})
            </span>
          )}
        </div>
      </div>
      <button
        type="button"
        className={`pwr-btn ${isOn ? 'on' : ''} ${busy || phase === 'pending' || phase === 'commanded' ? 'pending' : ''}`}
        disabled={!live || busy}
        aria-pressed={isOn}
        aria-label={isOn ? `Turn off ${name}` : `Turn on ${name}`}
        onClick={() => client.command(key, { kind: 'SetPlugPower', device: value.device, on: !isOn })}
      >
        <span className="pdot" aria-hidden="true" />
        {busy ? 'Sending…' : unknown ? 'Unknown' : isOn ? 'On' : 'Off'}
      </button>
    </div>

    <div className="dev-body">
      <div className="power-row">
        <div className="power-reading-col">
          <div className="watts-big">
            {power == null ? '—' : power.toFixed(1)} <span className="watts-unit">W</span>
          </div>
          <div className="power-sub">Live power</div>
        </div>
        <button
          type="button"
          className="spark-btn"
          aria-expanded={expanded}
          aria-label={expanded ? `Hide 24h power chart for ${name}` : `Show 24h power chart for ${name}`}
          title="Click to expand 24h power chart"
          onClick={onToggleChart}
        >
          <MiniSparkline points={energy?.points ?? []} active={(power ?? 0) > 5} />
        </button>
        <div className="kwh-sub">
          <div className="kwh-val">{estimatedKwh === null ? '—' : `${estimatedKwh.toFixed(2)} kWh`}</div>
          <div className="power-sub">
            {energy === null ? 'Awaiting 24h' : estimatedKwh === null ? 'Insufficient data' : `${duration(energy.energy_observed_ms)}`}
          </div>
        </div>
      </div>

      {(() => {
        if (primaryRule !== null) {
          const pill = formatKillSwitchPill(primaryRule, plug.receivedAt, now);
          return <div className="ks-face-row">
            <span className={`pill ${pill.tone}`}>⏱ Kill-switch: {pill.text}</span>
          </div>;
        }
        if (value.idle_since_ago_ms !== null && value.kill_switch_holdoff_secs != null) {
          const elapsed = duration(value.idle_since_ago_ms + Math.max(0, now - plug.receivedAt));
          const holdoff = duration(value.kill_switch_holdoff_secs * 1000);
          return <div className="ks-face-row">
            <span className="pill warn">⏱ Kill-switch: Idle {elapsed} / {holdoff}</span>
          </div>;
        }
        return null;
      })()}

      {showTassDiff && (
        <div className="tass-diff">
          <div>
            <small>Requested</small>
            <strong>{value.target_value == null ? '—' : label(value.target_value)}</strong>
            <span className="tass-sub">{phase === 'unset' ? 'No target' : `${label(owner)} · ${label(phase)}`}</span>
          </div>
          <div>
            <small>Reported</small>
            <strong>{unknown ? 'Unknown' : isOn ? 'On' : 'Off'}</strong>
            <span className="tass-sub">{stateAge}</span>
          </div>
        </div>
      )}

      {statuses.map(([statusKey, status]) => (
        <p key={statusKey} className={`command-feedback ${status.state}`} role={status.state === 'error' ? 'alert' : 'status'}>
          {status.message}
        </p>
      ))}

      {expanded && (
        <div className="plug-chart-expand">
          <div className="plug-chart-head">
            <span>24H POWER PROFILE</span>
            {history?.loading && <small>Updating…</small>}
          </div>
          {energy !== null && <PowerHistoryChart history={energy} device={name} compact={true} />}
          {(history === undefined || (history.loading && energy === null)) && (
            <div className="history-placeholder">{live ? 'Loading power history…' : 'History is available when connected.'}</div>
          )}
          {history?.error != null && (
            <div className="history-error" role="status">
              <span>{history.error}</span>
              <button type="button" className="text-button" disabled={!live || history.loading}
                onClick={() => client.loadPlugPowerHistory(value.device)}>Try again</button>
            </div>
          )}
        </div>
      )}
    </div>

    <div className="dev-foot">
      <button type="button" className="button sm" aria-expanded={expanded} onClick={onToggleChart}>
        {expanded ? '▾ Hide chart' : '📈 24h chart'}
      </button>
      <div className="dev-foot-actions">
        <PlugScheduleControls plug={value} name={name} commandKey={key} disabled={!live || busy} send={(cmdKey, cmd) => client.command(cmdKey, cmd)} />
        <button type="button" className="button sm" onClick={() => onOpenLog(value.device, name)}>Log</button>
      </div>
    </div>

    <details className="card-details">
      <summary>
        <span>Automation &amp; device</span>
        <span className="details-summary-meta">
          {value.kill_switch_rules.length > 0 ? `${value.kill_switch_rules.length} rule` : 'Details'}
        </span>
      </summary>
      <div className="card-details-body">
        {value.kill_switch_rules.length === 0 ? (
          <p className="detail-muted">No automatic power-off rules.</p>
        ) : value.kill_switch_rules.map(rule => (
          <div className="detail-block" key={rule.rule_name}>
            <div className="detail-heading">
              <strong>{rule.overridden ? 'Power-off rule' : label(rule.rule_name)}</strong>
              <span className="pill">{label(rule.state)}</span>
            </div>
            <p>Turns off below {rule.threshold_watts} W for {duration(rule.holdoff_secs * 1000)}{rule.overridden ? ' · Override active' : ''}.</p>
            {rule.idle_since_ago_ms != null && <p>Idle for {duration(rule.idle_since_ago_ms + Math.max(0, now - plug.receivedAt))}</p>}
          </div>
        ))}

        {value.schedule.timed_actions.length > 0 && (
          <div className="detail-block">
            <div className="detail-heading"><strong>Timed actions</strong></div>
            {value.schedule.timed_actions.map((action, idx) => (
              <p key={idx}>
                {action.action === 'on' ? 'Turn on' : action.action === 'off' ? 'Turn off' : 'Toggle'} at {action.time}
                {value.schedule.overridden ? ' · Override active' : ''}
              </p>
            ))}
          </div>
        )}

        {value.linked_switches.length > 0 && (
          <div className="detail-block">
            <div className="detail-heading"><strong>Linked switches</strong></div>
            {value.linked_switches.map(sw => (
              <div className="switch-device" key={sw.device}>
                <div className="switch-name">{label(sw.device)}</div>
                <ul className="switch-buttons">
                  {sw.buttons.map(btn => (
                    <li key={btn.button}>
                      <strong>{label(btn.button)}:</strong>{' '}
                      {btn.actions.map((act, idx) => (
                        <span key={idx}>{idx > 0 && ' · '}<em>{label(act.gesture)}</em> → {describeAction(act.description)}</span>
                      ))}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        )}

        <small className="device-id">{value.device}</small>
      </div>
    </details>
  </article>;
}

export function PlugsView({
  allPlugs,
  plugHistories,
  commands,
  live,
  search,
  onSearchChange,
  client,
  onOpenLog,
  onOpenSchedules,
}: {
  allPlugs: Timed<Plug>[];
  plugHistories: ReadonlyMap<string, HistoryStatus<PlugPowerHistory>>;
  commands: ReadonlyMap<string, CommandStatus>;
  live: boolean;
  search: string;
  onSearchChange: (value: string) => void;
  client: DashboardClient;
  onOpenLog: (entity: string, title: string) => void;
  onOpenSchedules: () => void;
}) {
  const [filter, setFilter] = useState<PlugsFilter>('all');
  const [sort, setSort] = useState<PlugsSort>('room');
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());

  const query = search.trim().toLowerCase();
  const matches = (...values: string[]) => query === '' || values.some(v => label(v).toLowerCase().includes(query) || v.toLowerCase().includes(query));

  const onCount = allPlugs.filter(p => p.value.actual_value?.on === true).length;
  const drawingCount = allPlugs.filter(p => (p.value.power_watts ?? 0) > 5).length;
  const staleCount = allPlugs.filter(p => isPlugStale(p.value)).length;

  let filtered = allPlugs.filter(p => {
    if (filter === 'on' && p.value.actual_value?.on !== true) return false;
    if (filter === 'drawing' && !((p.value.power_watts ?? 0) > 5)) return false;
    if (filter === 'stale' && !isPlugStale(p.value)) return false;
    return matches(p.value.device, p.value.display_name ?? '', p.value.room ?? '');
  });

  if (sort === 'watts') {
    filtered = [...filtered].sort((a, b) => (b.value.power_watts ?? -1) - (a.value.power_watts ?? -1));
  } else if (sort === 'kwh') {
    filtered = [...filtered].sort((a, b) => {
      const ak = plugHistories.get(a.value.device)?.data?.estimated_energy_kwh ?? -1;
      const bk = plugHistories.get(b.value.device)?.data?.estimated_energy_kwh ?? -1;
      return bk - ak;
    });
  }

  const toggleChart = (device: string) => {
    setExpanded(prev => {
      const next = new Set(prev);
      if (next.has(device)) next.delete(device);
      else next.add(device);
      return next;
    });
  };

  // Room grouping when sorted by room
  const byRoom = new Map<string, Timed<Plug>[]>();
  if (sort === 'room') {
    for (const p of filtered) {
      const r = plugRoom(p);
      const list = byRoom.get(r) ?? [];
      list.push(p);
      byRoom.set(r, list);
    }
  }

  return <div className="plugs-view">
    <div className="toolbar">
      <div className="search-wrap">
        <input
          className="search-input"
          type="search"
          aria-label="Search plugs"
          placeholder="Find a plug or room…"
          value={search}
          onChange={event => onSearchChange(event.target.value)}
        />
        <span className="pill filter-count" aria-live="polite">{filtered.length} of {allPlugs.length}</span>
      </div>

      <div className="chip-bar" role="group" aria-label="Filter plugs">
        <button type="button" className="filter-chip" aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>All ({allPlugs.length})</button>
        <button type="button" className="filter-chip" aria-pressed={filter === 'on'} onClick={() => setFilter('on')}>On ({onCount})</button>
        <button type="button" className="filter-chip" aria-pressed={filter === 'drawing'} onClick={() => setFilter('drawing')}>Drawing &gt;5W ({drawingCount})</button>
        <button type="button" className="filter-chip" aria-pressed={filter === 'stale'} onClick={() => setFilter('stale')}>Stale / Unknown ({staleCount})</button>
      </div>

      <div className="toolbar-right">
        <a
          href="#schedules"
          className="schedules-link"
          onClick={event => { event.preventDefault(); onOpenSchedules(); }}
        >
          View all schedules →
        </a>
        <select className="select-sm" aria-label="Sort plugs" value={sort} onChange={event => setSort(event.target.value as PlugsSort)}>
          <option value="room">Sort: Room</option>
          <option value="watts">Sort: Live Power ↓</option>
          <option value="kwh">Sort: 24h Energy ↓</option>
        </select>
      </div>
    </div>

    {sort === 'room' ? (
      [...byRoom.entries()].map(([roomName, items]) => {
        const roomKwh = totalPlugEnergyKwh(allPlugs.filter(p => plugRoom(p) === roomName), plugHistories);
        return <section className="room-cluster" id={sectionId(roomName)} aria-label={label(roomName)} key={roomName}>
          <div className="cluster-head">
            <div className="cluster-title">
              {label(roomName)}
              <span className="pill">{roomKwh === null ? '— kWh' : `${roomKwh.toFixed(2)} kWh`} last 24h</span>
            </div>
          </div>
          <div className="grid-auto-plugs">
            {items.map(item => (
              <PlugCard key={item.value.device} plug={item} live={live} history={plugHistories.get(item.value.device)}
                statuses={cardStatuses(commands, `plug:${item.value.device}`)} expanded={expanded.has(item.value.device)}
                onToggleChart={() => toggleChart(item.value.device)} client={client} onOpenLog={onOpenLog} />
            ))}
          </div>
        </section>;
      })
    ) : (
      <div className="grid-auto-plugs">
        {filtered.map(item => (
          <PlugCard key={item.value.device} plug={item} live={live} history={plugHistories.get(item.value.device)}
            statuses={cardStatuses(commands, `plug:${item.value.device}`)} expanded={expanded.has(item.value.device)}
            onToggleChart={() => toggleChart(item.value.device)} client={client} onOpenLog={onOpenLog} />
        ))}
      </div>
    )}

    {filtered.length === 0 && (
      <div className="card">
        <div className="card-body empty-card">
          <p>{allPlugs.length === 0 ? 'No smart plugs configured.' : 'No smart plugs match the current filter.'}</p>
          {(query !== '' || filter !== 'all') && (
            <button type="button" className="button sm" onClick={() => { onSearchChange(''); setFilter('all'); }}>Reset filters</button>
          )}
        </div>
      </div>
    )}
  </div>;
}
