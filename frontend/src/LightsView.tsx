import { useState } from 'react';
import { describeAction } from './AutomationRows';
import { LightScheduleControls, MotionScheduleControls } from './LightScheduleControls';
import { age, label } from './format';
import type { Light, Room, SwitchInfo, TimedAction } from './protocol';
import type { CommandStatus, DashboardClient, Timed } from './store';

type LightsFilter = 'all' | 'on' | 'motion';

function sectionId(name: string): string {
  return `section-${encodeURIComponent(name)}`;
}

function sceneName(room: Room, sceneId: number): string {
  const found = room.schedule.available_scenes.find(option => option.id === sceneId);
  if (found !== undefined && found.name.trim() !== '') {
    return found.name.replace(/^./, c => c.toUpperCase());
  }
  return `Scene ${sceneId}`;
}

function miredToKelvin(mireds: number): string {
  if (mireds <= 0) return '';
  return `${Math.round(1_000_000 / mireds)}K`;
}

function cardStatuses(commands: ReadonlyMap<string, CommandStatus>, key: string): [string, CommandStatus][] {
  return [...commands].filter(([name]) => name === key || name.startsWith(`${key}/`));
}

function SwitchMappings({ switches }: { switches: SwitchInfo[] }) {
  if (switches.length === 0) return null;
  return <div className="detail-block">
    <div className="detail-heading"><strong>Switch mappings</strong></div>
    {switches.map(sw => (
      <div className="switch-device" key={sw.device}>
        <div className="switch-name">{label(sw.device)}</div>
        {sw.buttons.length > 0 && (
          <ul className="switch-buttons">
            {sw.buttons.map(btn => (
              <li key={btn.button}>
                <strong>{label(btn.button)}:</strong>{' '}
                {btn.actions.map((act, idx) => (
                  <span key={`${act.gesture}-${idx}`}>
                    {idx > 0 && ' · '}
                    <em>{label(act.gesture)}</em> → {describeAction(act.description)}
                  </span>
                ))}
              </li>
            ))}
          </ul>
        )}
      </div>
    ))}
  </div>;
}

function TimedActionSummary({ actions }: { actions: TimedAction[] }) {
  if (actions.length === 0) return null;
  return <div className="detail-block">
    <div className="detail-heading"><strong>Timed actions</strong></div>
    {actions.map(action => (
      <p key={action.binding}>
        <strong>{label(action.binding)}</strong> · {describeAction(action.action)} at {action.time}
        {action.overridden ? ' · Override active' : ''}
      </p>
    ))}
  </div>;
}

function RoomCard({
  room,
  lights,
  live,
  compact,
  statuses,
  client,
  onOpenLog,
}: {
  room: Timed<Room>;
  lights: Timed<Light>[];
  live: boolean;
  compact: boolean;
  statuses: [string, CommandStatus][];
  client: DashboardClient;
  onOpenLog: (entity: string, title: string) => void;
}) {
  const value = room.value;
  const isOn = value.actual_value === 'on';
  const unknown = value.actual_value == null;
  const busy = statuses.some(([, status]) => status.state === 'pending');
  const key = `room:${value.name}`;
  const activeSceneId = value.target_value?.kind === 'on' ? value.target_value.scene_id : null;
  const requestedText = value.target_value == null
    ? '—'
    : value.target_value.kind === 'off'
      ? 'Off'
      : sceneName(value, value.target_value.scene_id);
  const reportedText = unknown ? 'Unknown' : isOn ? 'On' : 'Off';

  const phase = value.target?.phase ?? 'unset';
  const owner = value.target?.owner ?? '';
  const freshness = value.actual?.freshness ?? 'unknown';
  const mismatched = (value.target_value?.kind === 'on' && value.actual_value === 'off')
    || (value.target_value?.kind === 'off' && value.actual_value === 'on');
  const attention = busy || phase === 'pending' || phase === 'commanded' || phase === 'stale'
    || freshness !== 'fresh' || mismatched || unknown;
  const showTwoCol = !compact || attention;

  const firstSceneId = value.scene_ids[0] ?? value.schedule.available_scenes[0]?.id ?? null;
  const canTogglePower = live && !busy && (isOn || firstSceneId !== null);
  const togglePower = () => {
    if (isOn) {
      client.command(key, { kind: 'SetRoomOff', room: value.name });
    } else if (firstSceneId !== null) {
      client.command(key, { kind: 'RecallScene', room: value.name, scene_id: firstSceneId });
    }
  };

  // Motion summary for card footer pill
  const sensors = value.motion_rules.flatMap(rule => rule.sensors);
  const anyOccupied = value.motion_active_sensors.length > 0 || sensors.some(s => s.occupied === true);
  const luxSensor = sensors.find(s => s.illuminance != null);

  return <article className={`dev-card ${isOn ? 'is-on' : ''} ${freshness === 'stale' ? 'is-stale' : ''}`} aria-label={label(value.name)}>
    <div className="dev-top">
      <div className="dev-heading-col">
        <div className="dev-title">{label(value.name)}</div>
        <div className="dev-meta">
          {value.lights.length} {value.lights.length === 1 ? 'light' : 'lights'}
          {value.active_slot !== null && ` · ${label(value.active_slot)} slot`}
        </div>
      </div>
      <button
        type="button"
        className={`pwr-btn ${isOn ? 'on' : ''} ${busy || phase === 'pending' || phase === 'commanded' ? 'pending' : ''}`}
        disabled={!canTogglePower}
        aria-pressed={isOn}
        aria-label={isOn ? `Turn off ${label(value.name)}` : `Turn on ${label(value.name)}`}
        onClick={togglePower}
      >
        <span className="pdot" aria-hidden="true" />
        {busy ? 'Sending…' : unknown ? 'Unknown' : isOn ? 'On' : 'Off'}
      </button>
    </div>

    <div className="dev-body">
      {value.scene_ids.length > 0 && (
        <div className="scene-row" aria-label={`${label(value.name)} scenes`}>
          {value.scene_ids.map(id => {
            const name = sceneName(value, id);
            const active = activeSceneId === id && (isOn || phase === 'commanded' || phase === 'pending');
            return <button
              key={id}
              type="button"
              className={`scene-chip ${active ? 'active' : ''}`}
              disabled={!live || busy}
              aria-label={`Recall scene ${id} in ${label(value.name)}`}
              title={`Scene ${id}: ${name}`}
              onClick={() => client.command(key, { kind: 'RecallScene', room: value.name, scene_id: id })}
            >
              {name}
            </button>;
          })}
        </div>
      )}

      {showTwoCol ? (
        <div className={attention ? 'tass-diff' : 'tass-detailed'}>
          <div>
            <small>Requested</small>
            <strong>{requestedText}</strong>
            <span className="tass-sub">{phase === 'unset' ? 'No target' : `${label(owner)} · ${label(phase)}`}</span>
          </div>
          <div>
            <small>Reported</small>
            <strong>{reportedText}</strong>
            <span className="tass-sub">{!live ? 'Last known' : unknown ? 'Awaiting report' : `${label(freshness)} · ${age(value.actual, room.receivedAt, Date.now())}`}</span>
          </div>
        </div>
      ) : (
        <div className="tass-settled">
          <span>
            <span className={`freshness-dot ${live ? freshness : 'stale'}`} aria-hidden="true" />{' '}
            {!live ? 'Last known' : 'Fresh'} · {phase === 'unset' ? 'Unset' : `${label(phase)}${owner ? ` (${label(owner)})` : ''}`}
          </span>
          <span className="freshness-age">{age(value.actual, room.receivedAt, Date.now())}</span>
        </div>
      )}

      {statuses.map(([statusKey, status]) => (
        <p key={statusKey} className={`command-feedback ${status.state}`} role={status.state === 'error' ? 'alert' : 'status'}>
          {status.message}
        </p>
      ))}
    </div>

    <div className="dev-foot">
      <div className="dev-foot-left">
        {value.motion_rules.length > 0 ? (
          <label className={`motion-pill ${value.motion_enabled ? 'active' : ''}`} title="Toggle motion automation">
            <input
              type="checkbox"
              role="switch"
              className="sr-switch"
              aria-label={`Motion triggers in ${label(value.name)}`}
              checked={value.motion_enabled}
              disabled={!live || busy}
              onChange={event => client.command(key, { kind: 'SetMotionEnabled', room: value.name, enabled: event.target.checked })}
            />
            <span className={`motion-dot ${anyOccupied ? 'occ' : ''}`} aria-hidden="true" />
            <span>Motion {value.motion_enabled ? 'On' : 'Off'}</span>
            {luxSensor?.illuminance != null && <span className="mono">· {luxSensor.illuminance}lx</span>}
          </label>
        ) : (
          <span className="dev-foot-muted">Manual / Schedule</span>
        )}
      </div>
      <div className="dev-foot-actions">
        <LightScheduleControls room={value} commandKey={key} disabled={!live || busy} send={(cmdKey, cmd) => client.command(cmdKey, cmd)} />
        <button type="button" className="button sm" onClick={() => onOpenLog(value.name, label(value.name))}>Log</button>
      </div>
    </div>

    <details className="card-details">
      <summary>
        <span>Lights &amp; automation</span>
        <span className="details-summary-meta">
          {value.motion_rules.length > 0 ? (value.motion_enabled ? 'Motion enabled' : 'Motion disabled') : `${value.lights.length} members`}
        </span>
      </summary>
      <div className="card-details-body">
        {value.lights.length > 0 && (
          <div className="member-list">
            {value.lights.map(member => {
              const item = lights.find(l => l.value.device === member.device);
              const actual = item?.value.actual_value ?? null;
              const target = item?.value.target ?? null;
              const ct = actual?.color_temp != null ? miredToKelvin(actual.color_temp) : '';
              const pct = actual?.brightness != null ? `${Math.round((actual.brightness / 254) * 100)}%` : null;
              return <div className="member" key={member.device}>
                <span className={`small-dot ${actual == null ? 'unknown' : actual.on ? 'on' : 'off'}`} />
                <span title={member.device}>
                  {label(member.device)}
                  <small>{target == null || target.phase === 'unset' ? 'No target' : `${label(target.owner)} · ${label(target.phase)}`}</small>
                </span>
                <strong className="mono">
                  {actual == null ? 'Unknown' : !actual.on ? 'Off' : [pct ?? 'On', ct].filter(Boolean).join(' · ')}
                </strong>
              </div>;
            })}
          </div>
        )}

        {value.motion_rules.map(rule => (
          <div className="detail-block" key={rule.name}>
            <div className="detail-heading">
              <strong>{label(rule.name)}</strong>
              <span className="pill blue">{rule.mode}</span>
            </div>
            <p>{rule.active_slot === null ? 'No active slot' : label(rule.active_slot)} → {rule.targets.map(label).join(', ') || 'No targets'}</p>
            {rule.session_targets.length > 0 && <p>Active session: {rule.session_targets.map(label).join(', ')}</p>}
            {rule.cooldown_remaining_secs != null && (
              <p>Cooldown: {Math.max(0, Math.ceil(rule.cooldown_remaining_secs - (Date.now() - room.receivedAt) / 1000))}s</p>
            )}
            {rule.max_illuminance != null && <p>Activate below {rule.max_illuminance} lx</p>}
            <MotionScheduleControls rule={rule} commandKey={`${key}/motion/${rule.name}`} disabled={!live || busy} send={(cmdKey, cmd) => client.command(cmdKey, cmd)} />
            {rule.sensors.map(sensor => (
              <div className="sensor" key={sensor.device}>
                <span>{label(sensor.device)}</span>
                <strong>{sensor.occupied == null ? 'Unknown' : sensor.occupied ? 'Occupied' : 'Clear'}</strong>
                <small>{sensor.illuminance == null ? '—' : `${sensor.illuminance} lx`} · {sensor.freshness}</small>
                <small className="motion-event">
                  {sensor.last_event === null ? 'No live motion report since restart' : <>
                    Last event: <time dateTime={new Date(sensor.last_event.timestamp_epoch_ms).toISOString()} title={new Date(sensor.last_event.timestamp_epoch_ms).toLocaleString()}>
                      {new Date(sensor.last_event.timestamp_epoch_ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })}
                    </time> · {label(sensor.last_event.kind)}
                  </>}
                </small>
              </div>
            ))}
          </div>
        ))}

        <SwitchMappings switches={value.switches} />
        <TimedActionSummary actions={value.timed_actions} />
        <small className="device-id">{value.group_name}</small>
      </div>
    </details>
  </article>;
}

export function LightsView({
  rooms,
  lights,
  commands,
  live,
  search,
  onSearchChange,
  client,
  onOpenLog,
  onOpenSchedules,
}: {
  rooms: Timed<Room>[];
  lights: Timed<Light>[];
  commands: ReadonlyMap<string, CommandStatus>;
  live: boolean;
  search: string;
  onSearchChange: (value: string) => void;
  client: DashboardClient;
  onOpenLog: (entity: string, title: string) => void;
  onOpenSchedules: () => void;
}) {
  const [filter, setFilter] = useState<LightsFilter>('all');
  const [compact, setCompact] = useState(true);

  const query = search.trim().toLowerCase();
  const matches = (...values: string[]) => query === '' || values.some(v => label(v).toLowerCase().includes(query) || v.toLowerCase().includes(query));

  const onCount = rooms.filter(r => r.value.actual_value === 'on').length;
  const motionCount = rooms.filter(r => r.value.motion_rules.length > 0).length;

  const filtered = rooms.filter(room => {
    if (filter === 'on' && room.value.actual_value !== 'on') return false;
    if (filter === 'motion' && room.value.motion_rules.length === 0) return false;
    return matches(room.value.name, room.value.room, ...room.value.lights.map(l => l.device));
  });

  // Partition single-group rooms (packed into one compact multi-column grid) vs multi-group room clusters
  const byRoom = new Map<string, Timed<Room>[]>();
  for (const room of filtered) {
    const list = byRoom.get(room.value.room) ?? [];
    list.push(room);
    byRoom.set(room.value.room, list);
  }
  const singles: Timed<Room>[] = [];
  const clusters: [string, Timed<Room>[]][] = [];
  for (const [roomName, items] of byRoom.entries()) {
    if (items.length === 1) singles.push(items[0]!);
    else clusters.push([roomName, items]);
  }

  const anyOn = rooms.some(r => r.value.actual_value === 'on' || r.value.target_value?.kind === 'on');
  const turnAllOff = () => {
    for (const r of rooms) {
      if (r.value.actual_value === 'on' || r.value.target_value?.kind === 'on') {
        client.command(`room:${r.value.name}`, { kind: 'SetRoomOff', room: r.value.name });
      }
    }
  };
  const turnClusterOff = (items: Timed<Room>[]) => {
    for (const r of items) {
      client.command(`room:${r.value.name}`, { kind: 'SetRoomOff', room: r.value.name });
    }
  };

  return <div className="lights-view">
    <div className="toolbar">
      <div className="search-wrap">
        <input
          className="search-input"
          type="search"
          aria-label="Search lights"
          placeholder="Find room, group, or bulb…"
          value={search}
          onChange={event => onSearchChange(event.target.value)}
        />
        <span className="pill filter-count" aria-live="polite">{filtered.length} of {rooms.length}</span>
      </div>

      <div className="chip-bar" role="group" aria-label="Filter lights">
        <button type="button" className="filter-chip" aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>All ({rooms.length})</button>
        <button type="button" className="filter-chip" aria-pressed={filter === 'on'} onClick={() => setFilter('on')}>On ({onCount})</button>
        <button type="button" className="filter-chip" aria-pressed={filter === 'motion'} onClick={() => setFilter('motion')}>Motion ({motionCount})</button>
      </div>

      <div className="toolbar-right">
        <a
          href="#schedules"
          className="schedules-link"
          onClick={event => { event.preventDefault(); onOpenSchedules(); }}
        >
          View all schedules →
        </a>
        <button type="button" className="button sm" onClick={() => setCompact(v => !v)}>
          Density: {compact ? 'Compact' : 'Detailed TASS'}
        </button>
        <button type="button" className="button sm warn" disabled={!live || !anyOn} onClick={turnAllOff}>
          All Lights Off
        </button>
      </div>
    </div>

    {singles.length > 0 && (
      <section className="room-cluster" aria-label="Single-group rooms">
        <div className="cluster-head">
          <div className="cluster-title">
            Single-Group Rooms <span className="pill">{singles.length} {singles.length === 1 ? 'room' : 'rooms'}</span>
          </div>
        </div>
        <div className="grid-auto">
          {singles.map(item => (
            <div key={item.value.name} id={sectionId(item.value.room)} className="grid-card-anchor">
              <RoomCard room={item} lights={lights} live={live} compact={compact}
                statuses={cardStatuses(commands, `room:${item.value.name}`)} client={client} onOpenLog={onOpenLog} />
            </div>
          ))}
        </div>
      </section>
    )}

    {clusters.map(([roomName, items]) => {
      const clusterOn = items.some(r => r.value.actual_value === 'on' || r.value.target_value?.kind === 'on');
      return <section className="room-cluster" id={sectionId(roomName)} aria-label={label(roomName)} key={roomName}>
        <div className="cluster-head">
          <div className="cluster-title">
            {label(roomName)} <span className="pill">{items.length} groups</span>
          </div>
          <button type="button" className="button sm" disabled={!live || !clusterOn} onClick={() => turnClusterOff(items)}>
            Turn {label(roomName)} off
          </button>
        </div>
        <div className="grid-auto">
          {items.map(item => (
            <RoomCard key={item.value.name} room={item} lights={lights} live={live} compact={compact}
              statuses={cardStatuses(commands, `room:${item.value.name}`)} client={client} onOpenLog={onOpenLog} />
          ))}
        </div>
      </section>;
    })}

    {filtered.length === 0 && (
      <div className="card">
        <div className="card-body empty-card">
          <p>{rooms.length === 0 ? 'No light groups configured.' : 'No light groups match the current filter.'}</p>
          {(query !== '' || filter !== 'all') && (
            <button type="button" className="button sm" onClick={() => { onSearchChange(''); setFilter('all'); }}>Reset filters</button>
          )}
        </div>
      </div>
    )}
  </div>;
}
