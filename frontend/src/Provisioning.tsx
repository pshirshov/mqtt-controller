import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { label } from './format';

const phaseLabel = { reconciling: 'Reconciling devices and groups', scanning: 'Reading scenes', repairing: 'Repairing and verifying', idle: 'Idle' } as const;
const statusLabel = { match: 'Matches', mismatch: 'Differs', missing: 'Missing', unsupported: 'Unsupported', unknown: 'Unknown' } as const;
const repairLabel = { verified: 'Verified', already_matching: 'Already matches', changed: 'Scan again', unconfirmed: 'Not verified', unavailable: 'Unavailable' } as const;
const sceneKey = z.object({ ieee_address: z.string(), endpoint: z.number(), group_id: z.number(), scene_id: z.number() });
const sceneFields = z.object({
  transition_ds: z.number(), state: z.enum(['ON', 'OFF']).nullish(), brightness: z.number().nullish(),
  color_xy: z.tuple([z.number(), z.number()]).nullish(),
});
const inspection = z.object({
  key: sceneKey, room: z.string(), bulb: z.string(), scene_name: z.string(),
  status: z.enum(['match', 'mismatch', 'missing', 'unsupported', 'unknown']),
  observed: sceneFields.nullish(), expected: sceneFields.nullish(), reason: z.string().nullish(),
});
const scanProgress = z.discriminatedUnion('stage', [
  z.object({ stage: z.literal('loading_inventory') }),
  z.object({ stage: z.literal('checking_adapter') }),
  z.object({ stage: z.literal('reading'), total: z.number().int().positive(), completed: z.number().int().nonnegative(),
    current: z.object({ room_label: z.string(), bulb: z.string(), endpoint: z.number(), scene_id: z.number(), scene_name: z.string() }).nullable() }),
]);
const snapshotSchema = z.object({ admin_configured: z.boolean(), trusted_network: z.boolean().optional(), provisioning: z.object({
  phase: z.enum(['reconciling', 'scanning', 'repairing', 'idle']), rooms: z.array(z.string()),
  room: z.string().nullable(), finished_at: z.string().nullable(), review: z.string().nullable(),
  reconciliation: z.string().nullable(), error: z.string().nullable(),
  scan_progress: scanProgress.nullish(),
  scan: z.object({ issues: z.array(z.object({ room: z.string().nullish(), bulb: z.string().nullish(), reason: z.string() })), entries: z.array(inspection) }).nullable(),
  repairs: z.array(z.object({
    key: sceneKey, status: z.enum(['verified', 'already_matching', 'changed', 'unconfirmed', 'unavailable']),
    reason: z.string().nullish(), inspection: inspection.nullish(),
  })),
}) });
type Snapshot = z.infer<typeof snapshotSchema>;
type SceneKey = z.infer<typeof sceneKey>;
type SceneFields = z.infer<typeof sceneFields>;
const statusApi = '/api/provisioning';
const refreshMs = 2000;

function keyOf(key: SceneKey): string {
  return `${key.ieee_address}/${key.endpoint}/${key.group_id}/${key.scene_id}`;
}
function sceneDescription(fields: SceneFields | null | undefined): string {
  if (fields == null) return '—';
  return [fields.state, fields.brightness == null ? null : `level ${fields.brightness}`,
    fields.color_xy == null ? null : `XY ${fields.color_xy.join(', ')}`, `${fields.transition_ds / 10} s`]
    .filter(field => field != null).join(' · ');
}

function ScanProgress({ progress }: { progress: z.infer<typeof scanProgress> }) {
  if (progress.stage !== 'reading') {
    return <p className="page-subtitle" role="status">{progress.stage === 'loading_inventory'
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

export function Provisioning() {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [room, setRoom] = useState('');
  const [secret, setSecret] = useState('');
  const [selection, setSelection] = useState<{ review: string; keys: readonly string[] } | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const response = await fetch(statusApi, { signal: controller.signal, cache: 'no-store' });
        if (response.status === 404) throw new Error('Provisioning is not enabled.');
        if (!response.ok) throw new Error('Provisioning status is unavailable.');
        setSnapshot(snapshotSchema.parse(await response.json()));
        setLoadError(null);
      } catch (error) {
        if (!controller.signal.aborted) setLoadError(error instanceof Error ? error.message : 'Provisioning status is unavailable.');
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(refresh, refreshMs);
      }
    }
    void refresh();
    return () => { controller.abort(); clearTimeout(timer); };
  }, []);

  const data = snapshot?.provisioning;
  const review = data?.review ?? null;
  const selected = selection !== null && selection.review === review ? selection.keys : [];
  const entries = data?.scan?.entries ?? [];
  const repairs = new Map((data?.repairs ?? []).map(item => [keyOf(item.key), item]));
  const secure = window.isSecureContext;
  const adminConfigured = snapshot?.admin_configured === true;
  const trustedNetwork = snapshot?.trusted_network === true;
  const canStart = (trustedNetwork || (secure && adminConfigured && secret.length >= 32)) && !submitting && loadError === null && data?.phase === 'idle';

  async function submit(action: 'scan' | 'repair') {
    if (!canStart || (action === 'repair' && (review === null || selected.length === 0))) return;
    setSubmitting(true);
    setMessage(null);
    try {
      const payload = action === 'scan' ? { room: room || null } : {
        review, selected: entries.filter(item => selected.includes(keyOf(item.key))).map(item => item.key),
      };
      const response = await fetch(`${statusApi}/${action}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...(trustedNetwork ? {} : { Authorization: `Bearer ${secret}` }) },
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw new Error(typeof body?.error === 'string' ? body.error : 'The controller did not accept the job.');
      }
      setSelection(null);
      setMessage(action === 'scan' ? 'Scan requested.' : 'Repair requested. Check the per-device result below.');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Job acknowledgement unavailable. Check status before trying again.');
    } finally {
      setSubmitting(false);
    }
  }

  return <>
    <header className="page-header"><div><p className="eyebrow">MAINTENANCE</p><h1>Provisioning</h1>
      <p className="page-subtitle">Desired configuration: Nix · Scans read scene tables without recalling or modifying scenes.</p></div></header>
    {loadError !== null && <p className="connection-banner" role="alert">{loadError}</p>}
    {data !== undefined && <>
      <p className="provisioning-status" role="status">Worker: <strong>{phaseLabel[data.phase]}</strong>
        {data.finished_at !== null && <> · Scan finished {new Date(data.finished_at).toLocaleString()}</>}</p>
      {data.phase === 'scanning' && data.scan_progress != null && <ScanProgress progress={data.scan_progress} />}
      {data.reconciliation !== null && <p className="page-subtitle">Startup device and group reconciliation: {data.reconciliation}</p>}
      {data.error !== null && <p className="connection-banner" role="alert">{data.error}</p>}
      <div className="provisioning-actions">
        <label>Scope <select value={room} onChange={event => setRoom(event.target.value)}>
          <option value="">All lighting groups</option>{data.rooms.map(name => <option key={name} value={name}>{label(name)}</option>)}
        </select></label>
        {adminConfigured && secure && <label>Admin key <input type="password" autoComplete="off" value={secret}
          onChange={event => setSecret(event.target.value)} /></label>}
        <button className="button" disabled={!canStart} onClick={() => void submit('scan')}>Scan</button>
        <button className="button primary" disabled={!canStart || selected.length === 0} onClick={() => dialog.current?.showModal()}>
          Review repairs ({selected.length})</button>
      </div>
      {!adminConfigured && !trustedNetwork && <p className="page-subtitle">Status only: provisioning access is not configured.</p>}
      {adminConfigured && !secure && <p className="page-subtitle">Use a trusted HTTPS address or a loopback tunnel to start jobs.</p>}
      {message !== null && <p className="command-feedback" role="status">{message}</p>}
      {data.scan !== null && data.scan.issues.length > 0 && <ul className="connection-banner" aria-label="Scan diagnostics">
        {data.scan.issues.map((issue, index) => <li key={index}>{[issue.room, issue.bulb, issue.reason].filter(part => part != null).join(' · ')}</li>)}
      </ul>}
      {data.scan !== null && <div className="provisioning-results"><table>
        <caption>Scene table comparison · {data.room === null ? 'All lighting groups' : label(data.room)}</caption>
        <thead><tr><th scope="col">Repair</th><th scope="col">Scene</th><th scope="col">Device</th><th scope="col">Result</th><th scope="col">Stored → desired</th></tr></thead>
        <tbody>{entries.map(item => {
          const id = keyOf(item.key);
          const repaired = repairs.get(id);
          const reading = repaired?.inspection ?? item;
          const eligible = review !== null && (item.status === 'mismatch' || item.status === 'missing');
          const tone = repaired?.status === 'verified' || item.status === 'match' ? 'cool' : eligible ? 'warm' : 'neutral';
          return <tr key={id}><td>{eligible && <input type="checkbox" aria-label={`Select ${item.scene_name} on ${item.bulb}`}
            checked={selected.includes(id)} onChange={event => setSelection({ review, keys: event.target.checked ? [...selected, id] : selected.filter(key => key !== id) })} />}</td>
            <th scope="row">{item.key.scene_id} · {item.scene_name}<small>{label(item.room)}</small></th>
            <td>{label(item.bulb)} <small>Endpoint {item.key.endpoint}</small></td>
            <td><span className={`badge ${tone}`}>{repaired === undefined ? statusLabel[item.status] : repairLabel[repaired.status]}</span>
              {(repaired?.reason ?? reading.reason) != null && <small>{repaired?.reason ?? reading.reason}</small>}</td>
            <td>{sceneDescription(reading.observed)} → {sceneDescription(reading.expected)}</td></tr>;
        })}</tbody>
      </table>{entries.length === 0 && <p>No configured scenes in this scope.</p>}</div>}
    </>}
    <dialog className="schedule-dialog provisioning-review" ref={dialog} aria-labelledby="provisioning-review-title">
      <h2 id="provisioning-review-title">Apply {selected.length} scene {selected.length === 1 ? 'repair' : 'repairs'}?</h2>
      <p>Only selected entries are eligible. The controller rechecks the compared fields before writing and verifies them after. A repair replaces the whole stored scene entry.</p>
      <ul>{entries.filter(item => selected.includes(keyOf(item.key))).map(item =>
        <li key={keyOf(item.key)}>{label(item.room)} · {item.scene_name} · {label(item.bulb)} / {item.key.endpoint}</li>)}</ul>
      <div className="provisioning-actions"><button className="button" autoFocus onClick={() => dialog.current?.close()}>Cancel</button>
        <button className="button primary" disabled={!canStart || selected.length === 0} onClick={() => { dialog.current?.close(); void submit('repair'); }}>
          Apply {selected.length} {selected.length === 1 ? 'repair' : 'repairs'}</button></div>
    </dialog>
  </>;
}
