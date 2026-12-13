import { useEffect, useId, useRef, useState } from 'react';
import { label } from './format';
import {
  collectResults, inResult, isDrift, keyOf, snapshotSchema,
  type DeviceRow, type ScanIssue, type ScanProgress as Progress, type SceneEvidence, type SceneFields,
  type SettingStatus, type Snapshot,
} from './provisioningResults';

const phaseLabel = { reconciling: 'Reconciling devices and groups', scanning: 'Reading scenes', repairing: 'Repairing and verifying', idle: 'Idle' } as const;
const statusLabel = { match: 'Matches', mismatch: 'Differs', missing: 'Missing', unsupported: 'Unsupported', unknown: 'Unreadable' } as const;
const repairLabel = { verified: 'Verified', already_matching: 'Already matches', changed: 'Scan again', unconfirmed: 'Not verified', unavailable: 'Unavailable' } as const;
const settingsLabel: Record<SettingStatus, string> = {
  matched: 'Matched', confirmed: 'Bridge confirmed', sent_unverified: 'Sent, not verified',
  failed: 'Check failed', not_checked: 'Not checked', unmanaged: 'No managed settings',
};
const settingsTone = { matched: 'cool', confirmed: 'cool', sent_unverified: 'sent', failed: 'warm', not_checked: 'warm', unmanaged: 'neutral' } as const;
const resultOptions = {
  '': 'All results', attention: 'Needs attention (any check)', scene_drift: 'Scene drift or missing',
  scene_unreadable: 'Scene unreadable', ok: 'Settings matched or confirmed', ...settingsLabel,
};
const metrics = [
  ['', 'Configured devices'], ['ok', 'Settings matched / confirmed'],
  ['sent_unverified', 'Sent, not verified'], ['attention', 'Needs attention'],
] as const;
const statusApi = '/api/provisioning';
const refreshMs = 2000;

export interface ProvisioningSummary {
  total: number;
  matched: number;
  unverified: number;
  attention: number;
  phase: Snapshot['provisioning']['phase'];
  available: boolean;
}

export function summarizeProvisioning(snapshot: Snapshot): ProvisioningSummary {
  const data = snapshot.provisioning;
  const reconciliationFinished = data.reconciliation_finished_at != null;
  const { rows } = collectResults(data);
  return {
    total: rows.length,
    matched: rows.filter(row => inResult(row, 'ok', reconciliationFinished)).length,
    unverified: rows.filter(row => inResult(row, 'sent_unverified', reconciliationFinished)).length,
    attention: rows.filter(row => inResult(row, 'attention', reconciliationFinished)).length,
    phase: data.phase,
    available: true,
  };
}

export async function fetchProvisioningSummary(signal?: AbortSignal): Promise<ProvisioningSummary | null> {
  try {
    const response = await fetch(statusApi, { signal, cache: 'no-store' });
    if (!response.ok) return null;
    const parsed = snapshotSchema.safeParse(await response.json());
    if (!parsed.success) return null;
    return summarizeProvisioning(parsed.data);
  } catch {
    return null;
  }
}

function sceneDescription(fields: SceneFields | null | undefined): string {
  if (fields == null) return '—';
  return [fields.state, fields.brightness == null ? null : `level ${fields.brightness}`,
    fields.color_xy == null ? null : `XY ${fields.color_xy.join(', ')}`, `${fields.transition_ds / 10} s`]
    .filter(field => field != null).join(' · ');
}
function Stamp({ value }: { value: string }) {
  return <time dateTime={value}>{new Date(value).toLocaleString()}</time>;
}
function SettingsBadge({ status, reconciliationFinished }: { status: SettingStatus; reconciliationFinished: boolean }) {
  const tone = status === 'not_checked' && !reconciliationFinished ? 'neutral' : settingsTone[status];
  return <span className={`badge ${tone}`}>{settingsLabel[status]}</span>;
}
function ScanProgress({ progress }: { progress: Progress }) {
  if (progress.stage !== 'reading') {
    return <p className="provisioning-progress" role="status">{progress.stage === 'loading_inventory'
      ? 'Loading bridge inventory…' : 'Checking scene readback support…'}</p>;
  }
  const { completed, total, current } = progress;
  return <div className="provisioning-progress">
    <progress aria-label="Scene entries checked" value={completed} max={total} />
    <p role="status"><strong>{completed} of {total} scene entries checked</strong>
      {current !== null && <small>Reading now: {label(current.room_label)} · {label(current.bulb)} / endpoint {current.endpoint}
        {' · scene '}{current.scene_id}, {current.scene_name}</small>}</p>
  </div>;
}

function SceneSummary({ row }: { row: DeviceRow }) {
  const { matched, drift, unreadable, unverified } = row.counts;
  const issues = row.issues.length;
  if (row.scenes.length === 0 && issues === 0) {
    return row.device.kind === 'light' ? <span className="badge neutral">No scan result</span> : <>—</>;
  }
  const attention = [
    drift > 0 && `${drift} need${drift === 1 ? 's' : ''} repair`, unreadable > 0 && `${unreadable} unreadable`,
    unverified > 0 && `${unverified} not verified`, issues > 0 && `${issues} scan ${issues === 1 ? 'issue' : 'issues'}`,
  ].filter(Boolean).join(' · ');
  return attention ? <span className="badge warm">{attention}</span> : <span className="badge cool">{matched} matched</span>;
}

type SelectionProps = {
  eligible: ReadonlySet<string>;
  selected: ReadonlySet<string>;
  canSelect: boolean;
  toggle: (key: string, checked: boolean) => void;
};
function SceneList({ scenes, selection, unresolved = false }: { scenes: SceneEvidence[]; selection: SelectionProps; unresolved?: boolean }) {
  return <ul className="provisioning-scenes">{scenes.map(({ entry, checkedAt, current, repair }) => {
    const id = keyOf(entry.key);
    const reading = repair?.inspection ?? entry;
    const eligible = current && selection.eligible.has(id);
    const reason = repair?.reason ?? reading.reason;
    const tone = repair?.status === 'verified' || repair?.status === 'already_matching' || (repair === undefined && reading.status === 'match')
      ? 'cool' : repair !== undefined || isDrift(reading.status) ? 'warm' : 'neutral';
    return <li key={id}>
      {eligible && selection.canSelect && <input type="checkbox" aria-label={`Select ${entry.scene_name} on ${entry.bulb} · ${label(entry.room)} · group ${entry.key.group_id} / endpoint ${entry.key.endpoint} / scene ${entry.key.scene_id}`}
        checked={selection.selected.has(id)} onChange={event => selection.toggle(id, event.target.checked)} />}
      <div>
        <strong>{entry.key.scene_id} · {entry.scene_name}</strong>
        <small>{label(entry.room)} · group {entry.key.group_id} / endpoint {entry.key.endpoint}
          {unresolved && <> · {label(entry.bulb)} ({entry.key.ieee_address})</>}</small>
        <small>{current ? 'Latest scan' : 'Previous scan'}{checkedAt !== null && <> · Checked <Stamp value={checkedAt} /></>}</small>
        <small className="provisioning-scene-fields">{reading.status === 'missing' ? 'No stored entry' : sceneDescription(reading.observed)} → {sceneDescription(reading.expected)}</small>
        {reason != null && <small>{reason}</small>}
        {repair === undefined && isDrift(entry.status) && !eligible && <small>Scan again to select this entry.</small>}
      </div>
      <span className={`badge ${tone}`}>{repair === undefined ? statusLabel[reading.status] : repairLabel[repair.status]}</span>
    </li>;
  })}</ul>;
}

function IssueList({ issues }: { issues: ScanIssue[] }) {
  return <ul>{issues.map((issue, index) => <li key={index}>
    {[issue.room == null ? null : label(issue.room), issue.bulb, issue.reason].filter(part => part != null).join(' · ')}
  </li>)}</ul>;
}
function kindLabel(kind: string) {
  return kind === 'light' ? 'Bulb' : kind === 'trv' ? 'TRV' : label(kind);
}
function DeviceResultsRow({ row, expanded, toggle, selection, reconciliationFinished }: {
  row: DeviceRow;
  expanded: boolean;
  toggle: () => void;
  selection: SelectionProps;
  reconciliationFinished: boolean;
}) {
  const detailId = useId();
  const { device, scenes, issues } = row;
  const name = device.display_name ?? label(device.id);
  const type = kindLabel(device.kind);
  const protocol = device.protocol === 'zigbee' ? 'Zigbee' : 'Z-Wave';
  const summary = device.checks.find(check => check.status === device.status)?.detail;
  return <>
    <tr className="provisioning-device">
      <th scope="row">
        <button type="button" className="provisioning-expand" aria-expanded={expanded} aria-controls={detailId} onClick={toggle}>
          <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="m6 3.5 4.5 4.5L6 12.5" fill="none" stroke="currentColor" strokeWidth="1.5" /></svg>
          <span>{name}</span>
        </button>
        <small className="provisioning-device-meta">{device.id}</small>
        <small className="provisioning-device-meta provisioning-mobile">{device.room ?? 'No room'} · {type} · {protocol}</small>
      </th>
      <td className="provisioning-desktop">{device.room ?? '—'}</td>
      <td className="provisioning-desktop">{type} · {protocol}</td>
      <td><SettingsBadge status={device.status} reconciliationFinished={reconciliationFinished} />
        {summary !== undefined && <small className="provisioning-desktop">{summary}</small>}
        <small className="provisioning-mobile">Scenes: <SceneSummary row={row} /></small>
      </td>
      <td className="provisioning-desktop"><SceneSummary row={row} /></td>
    </tr>
    <tr id={detailId} className="provisioning-extra" hidden={!expanded}><td colSpan={5}>{expanded && <div className="provisioning-detail">
      <h3>{name} · settings</h3>
      {device.checks.length === 0 ? <p className="provisioning-note">No settings checks to show.</p> : <dl>
        {device.checks.map((check, index) => <div key={index}>
          <dt>{check.label} <SettingsBadge status={check.status} reconciliationFinished={reconciliationFinished} /></dt>
          <dd>{check.detail}</dd>
        </div>)}
      </dl>}
      {(device.kind === 'light' || scenes.length > 0 || issues.length > 0) && <>
        <h3 className="provisioning-scene-heading">Stored scenes</h3>
        {issues.length > 0 && <div className="provisioning-diagnostics"><strong>Scene scan issues</strong><IssueList issues={issues} /></div>}
        {scenes.length > 0 ? <SceneList scenes={scenes} selection={selection} /> : issues.length === 0 && <SceneSummary row={row} />}
      </>}
    </div>}</td></tr>
  </>;
}

export function Provisioning({ onSummary }: { onSummary?: (summary: ProvisioningSummary) => void }) {
  const [loaded, setLoaded] = useState<{ snapshot: Snapshot; revision: number } | null>(null);
  const [revision, setRevision] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [scope, setScope] = useState('');
  const [secret, setSecret] = useState('');
  const [selection, setSelection] = useState<{ review: string; keys: ReadonlySet<string> } | null>(null);
  const [filters, setFilters] = useState({ query: '', room: '', kind: '', result: '' });
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const search = useRef<HTMLInputElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const summaryCallback = useRef(onSummary);
  summaryCallback.current = onSummary;

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight = false;

    function schedule() {
      clearTimeout(timer);
      if (controller.signal.aborted || document.hidden) return;
      timer = setTimeout(() => { void refresh(); }, refreshMs);
    }

    async function refresh() {
      if (controller.signal.aborted || document.hidden || inFlight) return;
      inFlight = true;
      clearTimeout(timer);
      try {
        const response = await fetch(statusApi, { signal: controller.signal, cache: 'no-store' });
        if (response.status === 404) throw new Error('Provisioning is not enabled.');
        if (!response.ok) throw new Error('Provisioning status is unavailable.');
        const parsed = snapshotSchema.safeParse(await response.json());
        if (!parsed.success) throw new Error('Provisioning status is not in the expected format.');
        if (controller.signal.aborted) return;
        const { review, phase } = parsed.data.provisioning;
        setLoaded({ snapshot: parsed.data, revision });
        setLoadError(null);
        setSelection(old => old?.review === review && phase === 'idle' ? old : null);
        summaryCallback.current?.(summarizeProvisioning(parsed.data));
      } catch (error) {
        if (!controller.signal.aborted) setLoadError(error instanceof Error ? error.message : 'Provisioning status is unavailable.');
      } finally {
        inFlight = false;
        schedule();
      }
    }

    const onVisibility = () => {
      if (document.hidden) clearTimeout(timer);
      else void refresh();
    };
    document.addEventListener('visibilitychange', onVisibility);
    if (!document.hidden) void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [revision]);

  const snapshot = loaded?.snapshot;
  const data = snapshot?.provisioning;
  const reconciliationFinished = data?.reconciliation_finished_at != null;
  const review = data?.phase === 'idle' ? data.review : null;
  const eligible = (review !== null ? data?.scan?.entries ?? [] : []).filter(entry => isDrift(entry.status));
  const selected = eligible.filter(entry => selection?.review === review && selection.keys.has(keyOf(entry.key)));
  const secure = window.isSecureContext;
  const adminConfigured = snapshot?.admin_configured === true;
  const trustedNetwork = snapshot?.trusted_network === true;
  const fresh = loaded?.revision === revision && loadError === null && !submitting;
  const canStart = fresh && data?.phase === 'idle' && (trustedNetwork || (secure && adminConfigured && secret.length >= 32));

  async function submit(action: 'scan' | 'repair') {
    if (!canStart || (action === 'repair' && (review === null || selected.length === 0))) return;
    setSubmitting(true);
    setMessage(null);
    try {
      const payload = action === 'scan' ? { room: scope || null } : { review, selected: selected.map(item => item.key) };
      const response = await fetch(`${statusApi}/${action}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...(trustedNetwork ? {} : { Authorization: `Bearer ${secret}` }) },
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        if (action === 'repair' && response.status === 409) setSelection(null);
        const body = await response.json().catch(() => null);
        throw new Error(typeof body?.error === 'string' ? body.error : 'The controller did not accept the job.');
      }
      setSelection(null);
      setMessage(action === 'scan' ? 'Scan requested.' : 'Repair requested. Check the per-device result below.');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Job acknowledgement unavailable. Check status before trying again.');
    } finally {
      // Do not authorize another job from a status read that predated this request.
      setRevision(value => value + 1);
      setSubmitting(false);
    }
  }

  const { rows, unresolved, diagnostics } = data === undefined ? { rows: [], unresolved: [], diagnostics: [] } : collectResults(data);
  const query = filters.query.trim().toLowerCase();
  const visible = rows.filter(row => {
    const { id, display_name, room, kind } = row.device;
    return (!filters.room || room === filters.room) && (!filters.kind || kind === filters.kind)
      && inResult(row, filters.result, reconciliationFinished) && [display_name ?? label(id), id].some(value => value.toLowerCase().includes(query));
  });
  const rooms = [...new Set(rows.flatMap(({ device }) => device.room === null ? [] : [device.room]))].sort();
  const kinds = [...new Set(rows.map(({ device }) => device.kind))].sort((a, b) => kindLabel(a).localeCompare(kindLabel(b)));
  const selectedKeys = new Set(selected.map(entry => keyOf(entry.key)));
  const visibleIds = new Set(visible.map(({ device }) => device.id));
  const hidden = rows.reduce((count, row) => visibleIds.has(row.device.id) ? count :
    count + row.scenes.filter(({ entry }) => selectedKeys.has(keyOf(entry.key))).length, 0);
  const selectionProps: SelectionProps = {
    eligible: new Set(eligible.map(entry => keyOf(entry.key))), selected: selectedKeys, canSelect: fresh && review !== null,
    toggle: (key, checked) => {
      if (!fresh || review === null) return;
      setSelection(old => {
        const keys = new Set(old?.review === review ? old.keys : []);
        if (checked) keys.add(key);
        else keys.delete(key);
        return { review, keys };
      });
    },
  };
  function preset(result: string) { setFilters({ query: '', room: '', kind: '', result }); }
  function clearFilters() { preset(''); search.current?.focus(); }

  return <div className="provisioning-view">
    {loadError !== null && <p className="connection-banner" role="alert">{loadError}</p>}
    {data === undefined && loadError === null && <p className="provisioning-status" role="status">Loading provisioning status…</p>}
    {data !== undefined && <>
      <div className="provisioning-status" role="status">
        <p><strong>Startup reconciliation</strong>{data.reconciliation !== null && <>: {data.reconciliation}</>}
          {data.reconciliation_finished_at !== null && <> · <Stamp value={data.reconciliation_finished_at} /></>}
          {' · source: Nix'}</p>
        <p className="provisioning-note">Worker: <strong>{phaseLabel[data.phase]}</strong></p>
      </div>
      <div className="provisioning-metrics" role="group" aria-label="Device result summaries">
        {metrics.map(([value, name]) => <button type="button" key={value} aria-pressed={!query && !filters.room && !filters.kind && filters.result === value}
          onClick={() => preset(value)}>{name}<strong>{rows.filter(row => inResult(row, value, reconciliationFinished)).length}</strong></button>)}
      </div>
      <section className="provisioning-panel" aria-labelledby="provisioning-results-title">
        <section className="provisioning-scan" aria-labelledby="provisioning-scan-title">
          <h2 id="provisioning-scan-title">Scene scan</h2>
          <p className="provisioning-note">Read stored scenes by lighting group without recalling or modifying them. Device filters do not change the scan scope.</p>
          <div className="provisioning-actions">
            <div className="provisioning-field"><label htmlFor="provisioning-scope">Scan scope</label>
              <select id="provisioning-scope" value={scope} disabled={!fresh || data.phase !== 'idle'} onChange={event => setScope(event.target.value)}>
                <option value="">All lighting groups</option>{data.rooms.map(name => <option key={name} value={name}>{label(name)}</option>)}
              </select>
            </div>
            {!trustedNetwork && adminConfigured && secure && <div className="provisioning-field"><label htmlFor="provisioning-admin">Admin key</label>
              <input id="provisioning-admin" type="password" autoComplete="off" value={secret} onChange={event => setSecret(event.target.value)} />
            </div>}
            <button type="button" className="button" disabled={!canStart} onClick={() => void submit('scan')}>Scan</button>
            <button type="button" className="button primary" disabled={!canStart || selected.length === 0} onClick={() => dialog.current?.showModal()}>
              Review repairs ({selected.length})</button>
            <p className="provisioning-note provisioning-selection" role="status">{selected.length > 0 && <>
              {selected.length} selected · {hidden > 0 ? `${hidden} hidden by filters` : 'review before applying'}</>}</p>
          </div>
          {!adminConfigured && !trustedNetwork && <p className="provisioning-note">Status only: provisioning access is not configured.</p>}
          {!trustedNetwork && adminConfigured && !secure && <p className="provisioning-note">Use a trusted HTTPS address or a loopback tunnel to start jobs.</p>}
          {message !== null && <p className="command-feedback" role="status">{message}</p>}
          {data.error !== null && <p className="connection-banner" role="alert">{data.error}</p>}
          {data.phase === 'scanning' && data.scan_progress != null && <ScanProgress progress={data.scan_progress} />}
          {data.finished_at !== null && <p className="provisioning-note">Scan finished <Stamp value={data.finished_at} /> · {data.room === null ? 'All lighting groups' : label(data.room)}</p>}
          {data.scan !== null && data.scan.entries.length === 0 && data.scan.issues.length === 0 && <p className="provisioning-note">No configured scenes in this scope.</p>}
        </section>
        <div className="provisioning-results-heading">
          <h2 id="provisioning-results-title">Device results</h2>
          <p className="provisioning-note">Expand a device to see settings and, for bulbs, stored scene checks.</p>
        </div>
        <div className="provisioning-filters">
          <div className="provisioning-field provisioning-search"><label htmlFor="provisioning-search">Search</label>
            <input id="provisioning-search" ref={search} type="search" value={filters.query} placeholder="Name or device ID" autoComplete="off"
              onChange={event => setFilters({ ...filters, query: event.target.value })} />
          </div>
          <div className="provisioning-field"><label htmlFor="provisioning-room">Room</label>
            <select id="provisioning-room" value={filters.room} onChange={event => setFilters({ ...filters, room: event.target.value })}>
              <option value="">All rooms</option>{rooms.map(room => <option key={room}>{room}</option>)}
            </select>
          </div>
          <div className="provisioning-field"><label htmlFor="provisioning-type">Type</label>
            <select id="provisioning-type" value={filters.kind} onChange={event => setFilters({ ...filters, kind: event.target.value })}>
              <option value="">All types</option>{kinds.map(kind => <option key={kind} value={kind}>{kindLabel(kind)}</option>)}
            </select>
          </div>
          <div className="provisioning-field"><label htmlFor="provisioning-result">Result</label>
            <select id="provisioning-result" value={filters.result} onChange={event => setFilters({ ...filters, result: event.target.value })}>
              {Object.entries(resultOptions).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
            </select>
          </div>
          <button type="button" className="button" onClick={clearFilters}>Clear filters</button>
        </div>
        <table className="provisioning-results">
          <caption><span role="status">{visible.length} of {rows.length} devices shown</span></caption>
          <thead><tr><th scope="col">Device</th><th scope="col" className="provisioning-desktop">Room</th>
            <th scope="col" className="provisioning-desktop">Type</th><th scope="col">Settings</th>
            <th scope="col" className="provisioning-desktop">Stored scenes</th></tr></thead>
          <tbody>{visible.map(row => <DeviceResultsRow key={row.device.id} row={row} selection={selectionProps} reconciliationFinished={reconciliationFinished}
            expanded={expanded.has(row.device.id)} toggle={() => setExpanded(old => {
              const next = new Set(old);
              if (next.has(row.device.id)) next.delete(row.device.id);
              else next.add(row.device.id);
              return next;
            })} />)}</tbody>
        </table>
        {visible.length === 0 && <div className="provisioning-empty">
          <h3>{rows.length === 0 ? 'No device results yet' : 'No devices match'}</h3>
          {rows.length > 0 && <p className="provisioning-note">Try a different search or clear the filters.</p>}
        </div>}
        {(diagnostics.length > 0 || unresolved.length > 0) && <section className="provisioning-diagnostics" aria-label="Scan diagnostics">
          <h3>Scan diagnostics</h3>
          {diagnostics.length > 0 && <IssueList issues={diagnostics} />}
          {unresolved.length > 0 && <>
            <p className="provisioning-note">These scene entries could not be linked to a configured device.</p>
            <SceneList scenes={unresolved} selection={selectionProps} unresolved />
          </>}
        </section>}
        <p className="provisioning-note provisioning-footer">Settings reflect the latest provisioning run. Scene results reflect their last scan or repair check. Neither indicates live device health.</p>
      </section>
    </>}
    <dialog className="schedule-dialog provisioning-review" ref={dialog} aria-labelledby="provisioning-review-title">
      <h2 id="provisioning-review-title">{selected.length === 0 ? 'Review selected scene repairs' : `Apply ${selected.length} scene ${selected.length === 1 ? 'repair' : 'repairs'}?`}</h2>
      {selected.length === 0 ? <p>This review is no longer available. Scan again before selecting repairs.</p> : <>
        <p>Only selected entries are eligible. The controller rechecks the compared fields before writing and verifies them after. A repair replaces the whole stored scene entry.</p>
        {hidden > 0 && <p>{hidden} selected {hidden === 1 ? 'entry is' : 'entries are'} hidden by the device filters.</p>}
        {!fresh && <p role="status">{loadError ?? 'Waiting for current provisioning status…'}</p>}
        <ul>{selected.map(item => <li key={keyOf(item.key)}>{label(item.bulb)} ({item.key.ieee_address}) / endpoint {item.key.endpoint}
          {' · '}{label(item.room)} (group {item.key.group_id}) · scene {item.key.scene_id}, {item.scene_name}</li>)}</ul>
      </>}
      <div className="provisioning-actions"><button type="button" className="button" autoFocus onClick={() => dialog.current?.close()}>Cancel</button>
        <button type="button" className="button primary" disabled={!canStart || selected.length === 0}
          onClick={() => { dialog.current?.close(); void submit('repair'); }}>
          Apply {selected.length} {selected.length === 1 ? 'repair' : 'repairs'}</button></div>
    </dialog>
  </div>;
}
