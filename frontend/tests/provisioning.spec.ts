import { expect, test } from '@playwright/test';

const review = 'd40a97e8-615b-4ee0-8d6e-872ce8bcccc1';
const key = { ieee_address: '0x0011223344556677', endpoint: 11, group_id: 22, scene_id: 2 };
const unknownKey = { ...key, ieee_address: '0x0011223344556688' };
const oldKey = { ...key, group_id: 27 };
const adminKey = 'test-fixture-admin-key-not-for-production';
const desired = { state: 'ON', brightness: 254, color_xy: [33000, 31000], transition_ds: 4 };
const checkedAt = '2026-01-01T10:00:00Z';
const oldCheckedAt = '2026-01-01T09:00:00Z';
const mismatch = { key, room: 'test-room', bulb: 'ceiling-a', scene_name: 'Evening', status: 'mismatch',
  expected: desired, observed: { ...desired, brightness: 80 } };
const unreadable = { key: unknownKey, room: 'test-room', bulb: 'ceiling-b', scene_name: 'Evening', status: 'unknown', reason: 'No device reply' };
const reviewed = { admin_configured: true, provisioning: {
  phase: 'idle', rooms: ['test-room', 'lounge-all'], room: 'test-room', finished_at: checkedAt, review: review as string | null,
  reconciliation: '0 updated', reconciliation_finished_at: '2026-01-01T08:55:00Z' as string | null, error: null,
  repairs: [] as unknown[], device_results: [
    { id: 'ceiling-a', display_name: 'Lounge lamp', room: 'Lounge', protocol: 'zigbee', kind: 'light', status: 'matched',
      checks: [{ label: 'Name', status: 'matched', detail: 'Matched the bridge inventory.' }] },
    { id: 'ceiling-b', display_name: null, room: 'Bath', protocol: 'zigbee', kind: 'light', status: 'matched', checks: [] },
    { id: 'desk-relay', display_name: 'Desk relay', room: 'Office', protocol: 'zwave', kind: 'plug', status: 'sent_unverified',
      checks: [{ label: 'Indicator', status: 'sent_unverified', detail: 'Command sent; not read back.' }] },
    { id: 'hall-bulb', display_name: 'Hall bulb', room: 'Hall', protocol: 'zigbee', kind: 'light', status: 'not_checked', checks: [] },
    { id: 'hall-switch', display_name: 'Hall switch', room: 'Hall', protocol: 'zigbee', kind: 'switch', status: 'unmanaged', checks: [] },
  ],
  scene_history: [
    { device_id: 'ceiling-a' as string | null, checked_at: checkedAt, inspection: mismatch },
    { device_id: 'ceiling-b', checked_at: checkedAt, inspection: unreadable },
    { device_id: 'ceiling-a', checked_at: oldCheckedAt, inspection: { ...mismatch, key: oldKey, room: 'lounge-all', status: 'missing' } },
  ],
  scan: { issues: [] as { device_id?: string | null; room?: string; bulb?: string; reason: string }[], entries: [mismatch, unreadable] },
} };

test('scans an independent scope, then submits a selected entry hidden by filters only after confirmation', async ({ page }) => {
  const calls: unknown[] = [];
  const snapshot = structuredClone(reviewed);
  const newReview = '872063b5-f117-4d52-9868-f43bf6a6f851';
  await page.route(/\/api\/provisioning(?:\/(scan|repair))?$/, async route => {
    const request = route.request();
    if (request.method() === 'GET') return route.fulfill({ json: snapshot });
    calls.push({ path: new URL(request.url()).pathname, body: request.postDataJSON(), authorization: request.headers().authorization });
    snapshot.provisioning.review = null;
    if (request.url().endsWith('/scan')) snapshot.provisioning.phase = 'scanning';
    else snapshot.provisioning.repairs = [{ key, status: 'verified', inspection: { ...mismatch, status: 'match', observed: desired } }];
    return route.fulfill({ status: 202 });
  });
  await page.goto('/#provisioning');
  await expect(page.getByRole('heading', { name: 'Provisioning' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Scan', exact: true })).toBeDisabled();
  await page.getByLabel('Admin key').fill(adminKey);
  await page.getByRole('button', { name: 'Lounge lamp' }).click();
  await page.getByRole('checkbox', { name: /Select Evening on ceiling-a/ }).check();
  await page.getByLabel('Scan scope').selectOption('test-room');
  await page.getByLabel('Room', { exact: true }).selectOption('Office');
  await page.getByRole('button', { name: 'Scan', exact: true }).click();
  await expect(page.getByText('Scan requested.')).toBeVisible();
  await expect(page.getByText('Reading scenes', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Scan', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Review repairs (0)' })).toBeDisabled();
  await expect(page.getByLabel('Room', { exact: true })).toHaveValue('Office');
  await page.getByRole('button', { name: 'Clear filters' }).click();
  snapshot.provisioning.phase = 'idle';
  snapshot.provisioning.review = newReview;
  await expect(page.getByText('Matched the bridge inventory.').last()).toBeVisible();
  const previous = page.getByRole('listitem').filter({ hasText: 'Lounge all · group 27 / endpoint 11' });
  await expect(previous.getByText('Previous scan · Checked').locator('time')).toHaveAttribute('datetime', oldCheckedAt);
  await expect(previous.getByText('Scan again to select this entry.')).toBeVisible();
  await expect(page.getByRole('checkbox')).toHaveCount(1);
  await expect(page.getByRole('checkbox')).not.toBeChecked();
  await page.getByRole('checkbox', { name: /Select Evening on ceiling-a/ }).check();
  await page.getByLabel('Type', { exact: true }).selectOption('plug');
  await expect(page.getByText('1 selected · 1 hidden by filters')).toBeVisible();
  await expect(page.getByRole('checkbox')).toHaveCount(0);
  await page.getByRole('button', { name: 'Review repairs (1)' }).click();
  const dialog = page.getByRole('dialog', { name: 'Apply 1 scene repair?' });
  await expect(dialog.getByText(/Ceiling a .* endpoint 11 · Test room \(group 22\) · scene 2, Evening/)).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  expect(calls).toHaveLength(1);
  await page.getByRole('button', { name: 'Review repairs (1)' }).click();
  await dialog.getByRole('button', { name: 'Apply 1 repair' }).click();
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await expect(page.getByText('Verified', { exact: true })).toBeVisible();
  await expect(page.getByRole('checkbox')).toHaveCount(0);
  expect(calls).toEqual([
    { path: '/api/provisioning/scan', body: { room: 'test-room' }, authorization: `Bearer ${adminKey}` },
    { path: '/api/provisioning/repair', body: { review: newReview, selected: [key] }, authorization: `Bearer ${adminKey}` },
  ]);
});

test('trusted network submits a reviewed repair without an admin key or Authorization header', async ({ page }) => {
  const snapshot = { ...structuredClone(reviewed), admin_configured: false, trusted_network: true };
  const calls: unknown[] = [];
  await page.route(/\/api\/provisioning(?:\/repair)?$/, async route => {
    const request = route.request();
    if (request.method() === 'GET') return route.fulfill({ json: snapshot });
    calls.push({ payload: request.postDataJSON(), authorization: request.headers().authorization });
    snapshot.provisioning.review = null;
    snapshot.provisioning.repairs = [{ key, status: 'verified' }];
    return route.fulfill({ status: 202 });
  });
  await page.goto('/#provisioning');
  await expect(page.getByRole('button', { name: 'Scan', exact: true })).toBeEnabled();
  await expect(page.getByLabel('Admin key')).toHaveCount(0);
  await expect(page.getByText('Status only', { exact: false })).toHaveCount(0);
  await page.getByRole('button', { name: 'Lounge lamp' }).click();
  await page.getByRole('checkbox', { name: /Select Evening on ceiling-a/ }).check();
  await page.getByRole('button', { name: 'Review repairs (1)' }).click();
  await page.getByRole('button', { name: 'Apply 1 repair' }).click();
  await expect(page.getByText('Verified', { exact: true })).toBeVisible();
  expect(calls).toEqual([{ payload: { review, selected: [key] }, authorization: undefined }]);
});

test('keeps canonical device links, reports unmapped scenes, and attributes only scoped diagnostics', async ({ page }) => {
  const snapshot = { ...structuredClone(reviewed), admin_configured: false, trusted_network: true };
  snapshot.provisioning.scene_history[0].device_id = null;
  snapshot.provisioning.scene_history[2].device_id = 'no-such-device';
  snapshot.provisioning.scan.issues = [
    { device_id: null, room: 'test-room', reason: 'Group endpoint unavailable' },
    { device_id: 'no-such-device', bulb: 'Desk relay', reason: 'Device not in configured catalog' },
    { device_id: 'desk-relay', bulb: 'Unrelated bridge label', reason: 'Could not resolve bridge endpoint' },
  ];
  await page.route('**/api/provisioning', route => route.fulfill({ json: snapshot }));
  await page.goto('/#provisioning');
  const table = page.getByRole('table');
  await expect(table.getByRole('columnheader', { name: 'Stored scenes' })).toBeVisible();
  await expect(table.getByRole('row', { name: /Lounge lamp/ })).toContainText('No scan result');
  await page.getByRole('button', { name: 'Needs attention 3' }).click();
  await expect(page.getByText('3 of 5 devices shown')).toBeVisible();
  await expect(page.getByLabel('Result', { exact: true })).toHaveValue('attention');
  await page.getByRole('button', { name: 'Desk relay' }).click();
  await expect(table.getByText(/Could not resolve bridge endpoint/)).toBeVisible();
  await page.getByRole('button', { name: 'Ceiling b' }).click();
  await expect(table.getByText('No device reply')).toBeVisible();
  const diagnostics = page.getByRole('region', { name: 'Scan diagnostics' });
  await expect(diagnostics.getByText(/Group endpoint unavailable/)).toBeVisible();
  await expect(diagnostics.getByText(/Device not in configured catalog/)).toBeVisible();
  await expect(diagnostics.getByText(/could not be linked to a configured device/)).toBeVisible();
  await expect(diagnostics.getByText(/Previous scan/)).toBeVisible();
  await expect(diagnostics.getByRole('checkbox')).toHaveCount(1);
  await diagnostics.getByRole('checkbox').check();
  await expect(page.getByText('1 selected · review before applying')).toBeVisible();
  await page.getByLabel('Search').fill('CeIlInG-a');
  await expect(page.getByText('No devices match')).toBeVisible();
  await page.getByLabel('Result', { exact: true }).selectOption('');
  await expect(page.getByText('1 of 5 devices shown')).toBeVisible();
  await expect(table.getByRole('row', { name: /Lounge lamp/ })).toBeVisible();
  await expect(diagnostics.getByRole('checkbox')).toBeChecked();
});

test('shows live scan progress without inventing a total before device planning', async ({ page }) => {
  const snapshot = {
    ...structuredClone(reviewed), admin_configured: false, trusted_network: true,
    provisioning: { ...structuredClone(reviewed.provisioning), phase: 'scanning', scan: null as typeof reviewed.provisioning.scan | null,
      scan_progress: { stage: 'loading_inventory' } as unknown },
  };
  await page.route('**/api/provisioning', route => route.fulfill({ json: snapshot }));
  await page.goto('/#provisioning');
  const bar = page.getByRole('progressbar', { name: 'Scene entries checked' });
  await expect(page.getByText('Loading bridge inventory…')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Scan', exact: true })).toBeDisabled();
  await expect(bar).toHaveCount(0);
  snapshot.provisioning.scan_progress = { stage: 'checking_adapter' };
  await expect(page.getByText('Checking scene readback support…')).toBeVisible();
  await expect(bar).toHaveCount(0);
  snapshot.provisioning.scan_progress = {
    stage: 'reading', completed: 1, total: 3,
    current: { room_label: 'test-room', bulb: 'ceiling-b', endpoint: 11, scene_id: 2, scene_name: 'Evening' },
  };
  await expect(bar).toHaveAttribute('value', '1');
  await expect(bar).toHaveAttribute('max', '3');
  await expect(page.getByText('1 of 3 scene entries checked')).toBeVisible();
  await expect(page.getByText(/Reading now: Test Room · Ceiling B \/ endpoint 11 · scene 2, Evening/i)).toBeVisible();
  snapshot.provisioning.scan_progress = { stage: 'reading', completed: 3, total: 3, current: null };
  await expect(bar).toHaveAttribute('value', '3');
  await expect(page.getByText(/Reading now:/)).toHaveCount(0);
  snapshot.provisioning.phase = 'idle';
  snapshot.provisioning.scan = reviewed.provisioning.scan;
  snapshot.provisioning.scan_progress = null;
  await expect(bar).toHaveCount(0);
  await expect(page.getByRole('table')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Scan', exact: true })).toBeEnabled();
});

test('a status failure blocks an open review and a replacement review forgets the previous selection', async ({ page }) => {
  const snapshot = { ...structuredClone(reviewed), admin_configured: false, trusted_network: true };
  let available = true;
  await page.route('**/api/provisioning', route => available ? route.fulfill({ json: snapshot }) : route.fulfill({ status: 503 }));
  await page.goto('/#provisioning');
  await page.getByRole('button', { name: 'Lounge lamp' }).click();
  const checkbox = page.getByRole('checkbox', { name: /Select Evening on ceiling-a/ });
  await checkbox.check();
  await page.getByRole('button', { name: 'Review repairs (1)' }).click();
  const dialog = page.getByRole('dialog');
  const apply = dialog.getByRole('button', { name: 'Apply 1 repair' });
  await expect(apply).toBeEnabled();
  available = false;
  await expect(apply).toBeDisabled();
  available = true;
  snapshot.provisioning.review = null;
  await expect(dialog.getByText(/This review is no longer available/)).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  snapshot.provisioning.review = 'a4d743df-88d5-4e16-930e-408a7ba6ef0e';
  await expect(checkbox).toBeVisible();
  await expect(checkbox).not.toBeChecked();
  await expect(page.getByRole('button', { name: 'Review repairs (0)' })).toBeDisabled();
});

test('planned startup checks count as attention only after reconciliation finishes', async ({ page }) => {
  const snapshot = structuredClone(reviewed);
  snapshot.provisioning.phase = 'reconciling';
  snapshot.provisioning.reconciliation_finished_at = null;
  snapshot.provisioning.scene_history = [];
  await page.route('**/api/provisioning', route => route.fulfill({ json: snapshot }));
  await page.goto('/#provisioning');
  await expect(page.getByRole('button', { name: 'Needs attention 0' })).toBeVisible();
  await expect(page.getByRole('row', { name: /Hall bulb/ })).toContainText('Not checked');
  await expect(page.getByRole('row', { name: /Hall switch/ })).toContainText('No managed settings');
  snapshot.provisioning.reconciliation_finished_at = checkedAt;
  snapshot.provisioning.phase = 'idle';
  await page.getByRole('button', { name: 'Needs attention 1' }).click();
  await expect(page.getByText('1 of 5 devices shown')).toBeVisible();
  await expect(page.getByRole('row', { name: /Hall bulb/ })).toBeVisible();
});

test('provisioning results and fields follow the operating system dark theme', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.route('**/api/provisioning', route => route.fulfill({ json: reviewed }));
  await page.goto('/#provisioning');
  await expect(page.getByRole('region', { name: 'Device results' })).toHaveCSS('background-color', 'rgb(26, 36, 33)');
  await expect(page.getByLabel('Scan scope')).toHaveCSS('background-color', 'rgb(21, 30, 27)');
  await expect(page.getByLabel('Admin key')).toHaveCSS('color-scheme', 'dark');
});

test('320px navigation reaches status-only provisioning with compact results and no horizontal page scroll', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 740 });
  await page.route('**/api/provisioning', route => route.fulfill({ json: { ...reviewed, admin_configured: false } }));
  await page.goto('/#lights');
  await page.getByRole('link', { name: 'Provisioning', exact: true }).click();
  await expect(page.getByText(/Status only/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Scan', exact: true })).toBeDisabled();
  await expect(page.getByRole('columnheader', { name: 'Stored scenes' })).toHaveCount(0);
  const row = page.getByRole('row', { name: /Lounge lamp/ });
  await expect(row.getByText(/Scenes:/)).toBeVisible();
  await expect(row.getByText('Lounge · Bulb · Zigbee')).toBeVisible();
  await row.getByRole('button').click();
  await expect(page.getByText('Test room · group 22 / endpoint 11')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
