import { z } from 'zod';

const settingStatus = z.enum(['matched', 'confirmed', 'sent_unverified', 'failed', 'not_checked', 'unmanaged']);
const deviceResult = z.object({
  id: z.string(), display_name: z.string().nullable(), room: z.string().nullable(), kind: z.string(),
  protocol: z.enum(['zigbee', 'zwave']), status: settingStatus,
  checks: z.array(z.object({ label: z.string(), status: settingStatus, detail: z.string() })),
});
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
const scanIssue = z.object({ device_id: z.string().nullish(), room: z.string().nullish(), bulb: z.string().nullish(), reason: z.string() });
const sceneRepair = z.object({
  key: sceneKey, status: z.enum(['verified', 'already_matching', 'changed', 'unconfirmed', 'unavailable']),
  reason: z.string().nullish(), inspection: inspection.nullish(),
});
const scanProgress = z.discriminatedUnion('stage', [
  z.object({ stage: z.literal('loading_inventory') }),
  z.object({ stage: z.literal('checking_adapter') }),
  z.object({ stage: z.literal('reading'), total: z.number().int().positive(), completed: z.number().int().nonnegative(),
    current: z.object({ room_label: z.string(), bulb: z.string(), endpoint: z.number(), scene_id: z.number(), scene_name: z.string() }).nullable() }),
]);
export const snapshotSchema = z.object({ admin_configured: z.boolean(), trusted_network: z.boolean().optional(), provisioning: z.object({
  phase: z.enum(['reconciling', 'scanning', 'repairing', 'idle']), rooms: z.array(z.string()),
  room: z.string().nullable(), finished_at: z.string().nullable(), review: z.string().nullable(),
  reconciliation: z.string().nullable(), error: z.string().nullable(),
  device_results: z.array(deviceResult), reconciliation_finished_at: z.string().nullable(),
  scene_history: z.array(z.object({ device_id: z.string().nullable(), checked_at: z.string(), inspection })),
  scan_progress: scanProgress.nullish(),
  scan: z.object({ issues: z.array(scanIssue), entries: z.array(inspection) }).nullable(), repairs: z.array(sceneRepair),
}) });
export type Snapshot = z.infer<typeof snapshotSchema>;
export type ScanProgress = z.infer<typeof scanProgress>;
export type SceneFields = z.infer<typeof sceneFields>;
export type Inspection = z.infer<typeof inspection>;
export type SettingStatus = z.infer<typeof settingStatus>;
export type ScanIssue = z.infer<typeof scanIssue>;

export function keyOf(key: z.infer<typeof sceneKey>): string {
  return `${key.ieee_address}/${key.endpoint}/${key.group_id}/${key.scene_id}`;
}
export function isDrift(status: Inspection['status']): boolean {
  return status === 'mismatch' || status === 'missing';
}

export type SceneEvidence = {
  entry: Inspection;
  checkedAt: string | null;
  current: boolean;
  repair?: z.infer<typeof sceneRepair>;
};
export type DeviceRow = {
  device: z.infer<typeof deviceResult>;
  scenes: SceneEvidence[];
  issues: ScanIssue[];
  counts: Record<'matched' | 'drift' | 'unreadable' | 'unverified', number>;
};

function sceneCount({ entry, repair }: SceneEvidence): keyof DeviceRow['counts'] {
  if (repair?.status === 'verified' || repair?.status === 'already_matching') return 'matched';
  if (repair?.status === 'unavailable') return 'unreadable';
  if (repair !== undefined) return 'unverified';
  if (entry.status === 'match') return 'matched';
  return isDrift(entry.status) ? 'drift' : 'unreadable';
}

export function collectResults(data: Snapshot['provisioning']) {
  const devices = new Map<string, DeviceRow>(data.device_results.map(device => [device.id, {
    device, scenes: [], issues: [], counts: { matched: 0, drift: 0, unreadable: 0, unverified: 0 },
  }]));
  const current = new Map((data.scan?.entries ?? []).map(entry => [keyOf(entry.key), entry]));
  const repairs = new Map(data.repairs.map(repair => [keyOf(repair.key), repair]));
  const unresolved: SceneEvidence[] = [];
  for (const { device_id, checked_at, inspection } of data.scene_history) {
    const key = keyOf(inspection.key);
    const entry = current.get(key);
    const scene = { entry: entry ?? inspection, checkedAt: checked_at, current: entry !== undefined, repair: repairs.get(key) };
    current.delete(key);
    const row = device_id === null ? undefined : devices.get(device_id);
    if (row === undefined) unresolved.push(scene);
    else {
      row.scenes.push(scene);
      row.counts[sceneCount(scene)]++;
    }
  }
  // Preserve a current finding even when no history row identifies its device.
  for (const [key, entry] of current) {
    unresolved.push({ entry, checkedAt: data.finished_at, current: true, repair: repairs.get(key) });
  }
  const diagnostics: ScanIssue[] = [];
  for (const issue of data.scan?.issues ?? []) {
    const row = issue.device_id == null ? undefined : devices.get(issue.device_id);
    if (row === undefined) diagnostics.push(issue);
    else row.issues.push(issue);
  }
  return { rows: [...devices.values()], unresolved, diagnostics };
}

export function inResult({ device, issues, counts }: DeviceRow, filter: string, reconciliationFinished: boolean): boolean {
  switch (filter) {
    case '': return true;
    case 'attention': return device.status === 'failed' || (reconciliationFinished && device.status === 'not_checked')
      || issues.length > 0 || counts.drift > 0 || counts.unreadable > 0 || counts.unverified > 0;
    case 'scene_drift': return counts.drift > 0;
    case 'scene_unreadable': return counts.unreadable > 0 || issues.length > 0;
    case 'ok': return device.status === 'matched' || device.status === 'confirmed';
    default: return device.status === filter;
  }
}
