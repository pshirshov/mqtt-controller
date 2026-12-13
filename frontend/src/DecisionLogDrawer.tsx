import { useEffect } from 'react';
import { label } from './format';
import type { ActionDto } from './protocol';
import type { DashboardClient, DashboardState } from './store';

export interface LogDrawerTarget {
  entity: string | null;
  title: string;
}

function formatClock(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

function formatDateTime(timestamp: number): string {
  return new Date(timestamp).toLocaleString();
}

function ActionsList({ actions }: { actions: ActionDto[] }) {
  if (actions.length === 0) return null;
  return <div className="log-actions">
    {actions.map((action, index) => (
      <div className="log-action" key={`${action.target}-${index}`}>
        <span className="pill">{action.target_kind}</span>
        <strong>{label(action.target)}</strong>
        <code className="mono">{action.payload_json}</code>
      </div>
    ))}
  </div>;
}

export function DecisionLogDrawer({
  target,
  state,
  client,
  onClose,
}: {
  target: LogDrawerTarget | null;
  state: DashboardState;
  client: DashboardClient;
  onClose: () => void;
}) {
  const entity = target?.entity ?? null;

  useEffect(() => {
    if (target === null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [target, onClose]);

  useEffect(() => {
    if (entity !== null && state.ready) {
      client.loadEntityLog(entity, { limit: 30 });
    }
  }, [entity, state.ready, client]);

  if (target === null) return null;

  const entityStatus = entity === null ? undefined : state.entityLogs.get(entity);
  const oldestTs = entityStatus?.entries.at(-1)?.timestamp_epoch_ms;

  return <div className="drawer-backdrop" onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <aside className="drawer" role="dialog" aria-modal="true" aria-labelledby="decision-drawer-title">
      <div className="drawer-head">
        <div>
          <div className="drawer-eyebrow">{entity === null ? 'LIVE EVENT STREAM' : 'ENTITY DECISION LOG'}</div>
          <h2 id="decision-drawer-title">{target.title}</h2>
        </div>
        <div className="drawer-head-actions">
          {entity !== null && (
            <button type="button" className="button sm" disabled={!state.ready || entityStatus?.loading === true}
              onClick={() => client.loadEntityLog(entity, { limit: 30 })}>Refresh</button>
          )}
          <button type="button" className="button sm" onClick={onClose} aria-label="Close decision log">✕ Close</button>
        </div>
      </div>
      <div className="drawer-body">
        {entity === null ? (
          state.recentEvents.length === 0 ? (
            <div className="log-empty">
              <p><strong>No live events captured yet</strong></p>
              <p>Controller decisions and emitted MQTT actions stream here in real time while connected.</p>
            </div>
          ) : state.recentEvents.map(entry => (
            <article className="log-entry" key={entry.seq}>
              <div className="log-entry-head">
                <strong>{entry.event_summary}</strong>
                <time className="mono" dateTime={new Date(entry.timestamp_epoch_ms).toISOString()} title={formatDateTime(entry.timestamp_epoch_ms)}>
                  {formatClock(entry.timestamp_epoch_ms)}
                </time>
              </div>
              {entry.involved_entities.length > 0 && (
                <div className="log-entities">
                  {entry.involved_entities.map(item => <span className="pill blue" key={item}>{label(item)}</span>)}
                </div>
              )}
              {entry.decisions.length > 0 && (
                <ul className="log-decisions">
                  {entry.decisions.map((decision, idx) => <li key={idx}>{decision}</li>)}
                </ul>
              )}
              <ActionsList actions={entry.actions_emitted} />
            </article>
          ))
        ) : (
          <>
            {entityStatus?.error != null && (
              <div className="connection-banner" role="alert">
                <span>{entityStatus.error}</span>
                <button type="button" className="text-button" disabled={!state.ready || entityStatus.loading}
                  onClick={() => client.loadEntityLog(entity, { limit: 30 })}>Try again</button>
              </div>
            )}
            {entityStatus?.loading && entityStatus.entries.length === 0 && (
              <p className="log-empty">Loading decision history for {target.title}…</p>
            )}
            {entityStatus !== undefined && !entityStatus.loading && entityStatus.entries.length === 0 && entityStatus.error === null && (
              <div className="log-empty">
                <p><strong>No recorded decisions for {target.title}</strong></p>
                <p>Events involving <code>{entity}</code> will appear here once recorded by the controller.</p>
              </div>
            )}
            {(entityStatus?.entries ?? []).map(entry => (
              <article className="log-entry" key={entry.id}>
                <div className="log-entry-head">
                  <strong>{entry.event_summary}</strong>
                  <time className="mono" dateTime={new Date(entry.timestamp_epoch_ms).toISOString()} title={formatDateTime(entry.timestamp_epoch_ms)}>
                    {formatDateTime(entry.timestamp_epoch_ms)}
                  </time>
                </div>
                {entry.decisions.length > 0 && (
                  <ul className="log-decisions">
                    {entry.decisions.map((decision, idx) => <li key={idx}>{decision}</li>)}
                  </ul>
                )}
                <ActionsList actions={entry.actions_emitted} />
              </article>
            ))}
            {entityStatus?.hasMore && oldestTs !== undefined && (
              <button type="button" className="button" disabled={!state.ready || entityStatus.loading}
                onClick={() => client.loadEntityLog(entity, { beforeTsMs: oldestTs, limit: 30 })}>
                {entityStatus.loading ? 'Loading older…' : 'Load older entries'}
              </button>
            )}
          </>
        )}
      </div>
    </aside>
  </div>;
}
