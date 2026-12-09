import { expect, test } from '@playwright/test';

const review = 'd40a97e8-615b-4ee0-8d6e-872ce8bcccc1';
const key = { ieee_address: '0x0011223344556677', endpoint: 11, group_id: 22, scene_id: 2 };
const unknownKey = { ...key, ieee_address: '0x0011223344556688' };
const adminKey = 'test-fixture-admin-key-not-for-production';
const desired = { state: 'ON', brightness: 254, color_xy: [33000, 31000], transition_ds: 4 };
const reviewed = { admin_configured: true, provisioning: {
  phase: 'idle', rooms: ['test-room'], room: 'test-room', finished_at: '2026-01-01T10:00:00Z', review,
  reconciliation: '0 updated', error: null, repairs: [] as unknown[],
  scan: { issues: [], entries: [
    { key, room: 'test-room', bulb: 'ceiling-a', scene_name: 'Evening', status: 'mismatch',
      expected: desired, observed: { ...desired, brightness: 80 } },
    { key: unknownKey, room: 'test-room', bulb: 'ceiling-b', scene_name: 'Evening', status: 'unknown', reason: 'No device reply' },
  ] },
} };

test('scans a scope, and submits only the selected compared entry after confirmation', async ({ page }) => {
  const calls: unknown[] = [];
  const snapshot = structuredClone(reviewed);
  await page.route(/\/api\/provisioning(?:\/(scan|repair))?$/, async route => {
    const request = route.request();
    if (request.method() === 'GET') return route.fulfill({ json: snapshot });
    calls.push({ path: new URL(request.url()).pathname, body: request.postDataJSON(), authorization: request.headers().authorization });
    if (request.url().endsWith('/repair')) {
      snapshot.provisioning.repairs = [{ key, status: 'verified' }];
    }
    return route.fulfill({ status: 202 });
  });
  await page.goto('/#provisioning');
  await expect(page.getByRole('heading', { name: 'Provisioning' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Scan', exact: true })).toBeDisabled();
  await page.getByLabel('Admin key').fill(adminKey);
  await page.getByLabel('Scope').selectOption('test-room');
  await page.getByRole('button', { name: 'Scan', exact: true }).click();
  await expect(page.getByText('Scan requested.')).toBeVisible();
  await expect(page.getByRole('checkbox')).toHaveCount(1);
  await expect(page.getByText('No device reply')).toBeVisible();
  await page.getByRole('checkbox', { name: 'Select Evening on ceiling-a' }).check();
  await page.getByRole('button', { name: 'Review repairs (1)' }).click();
  let dialog = page.getByRole('dialog', { name: 'Apply 1 scene repair?' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  expect(calls).toHaveLength(1);
  await page.getByRole('button', { name: 'Review repairs (1)' }).click();
  dialog = page.getByRole('dialog', { name: 'Apply 1 scene repair?' });
  await dialog.getByRole('button', { name: 'Apply 1 repair' }).click();
  await expect(page.getByText('Verified', { exact: true })).toBeVisible();
  expect(calls).toEqual([
    { path: '/api/provisioning/scan', body: { room: 'test-room' }, authorization: `Bearer ${adminKey}` },
    { path: '/api/provisioning/repair', body: { review, selected: [key] }, authorization: `Bearer ${adminKey}` },
  ]);
});

test('trusted network submits a reviewed repair without an admin key or Authorization header', async ({ page }) => {
  const snapshot = { ...structuredClone(reviewed), admin_configured: false, trusted_network: true };
  const calls: unknown[] = [];
  await page.route(/\/api\/provisioning(?:\/repair)?$/, async route => {
    const request = route.request();
    if (request.method() === 'GET') return route.fulfill({ json: snapshot });
    calls.push({ payload: request.postDataJSON(), authorization: request.headers().authorization });
    snapshot.provisioning.repairs = [{ key, status: 'verified' }];
    return route.fulfill({ status: 202 });
  });
  await page.goto('/#provisioning');
  await expect(page.getByRole('button', { name: 'Scan', exact: true })).toBeEnabled();
  await expect(page.getByLabel('Admin key')).toHaveCount(0);
  await expect(page.getByText('Status only', { exact: false })).toHaveCount(0);
  await page.getByRole('checkbox', { name: 'Select Evening on ceiling-a' }).check();
  await page.getByRole('button', { name: 'Review repairs (1)' }).click();
  await page.getByRole('button', { name: 'Apply 1 repair' }).click();
  await expect(page.getByText('Verified', { exact: true })).toBeVisible();
  expect(calls).toEqual([{ payload: { review, selected: [key] }, authorization: undefined }]);
});

test('shows live scan progress without inventing a total before device planning', async ({ page }) => {
  const snapshot = {
    ...structuredClone(reviewed),
    provisioning: { ...reviewed.provisioning, phase: 'scanning', scan: null as typeof reviewed.provisioning.scan | null,
      scan_progress: { stage: 'loading_inventory' } as unknown },
  };
  await page.route('**/api/provisioning', route => route.fulfill({ json: snapshot }));
  await page.goto('/#provisioning');
  const bar = page.getByRole('progressbar', { name: 'Scene entries checked' });
  await expect(page.getByText('Loading bridge inventory…')).toBeVisible();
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
});

test('320px navigation reaches status-only provisioning without horizontal page scroll', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 740 });
  await page.route('**/api/provisioning', route => route.fulfill({ json: { ...reviewed, admin_configured: false } }));
  await page.goto('/#lights');
  await page.getByRole('link', { name: 'Provisioning', exact: true }).click();
  await expect(page.getByText(/Status only/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Scan', exact: true })).toBeDisabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
