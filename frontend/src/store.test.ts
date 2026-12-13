import { describe, expect, it } from 'vitest';
import fixture from '../tests/snapshot.json';
import { DashboardClient } from './store';
import { TestRuntime } from './test-runtime';
import { snapshotSchema, type ControlCommand } from './protocol';

function setup() {
  const runtime = new TestRuntime();
  const client = new DashboardClient(runtime);
  client.start();
  const socket = runtime.latest(); socket.open(); socket.pong();
  socket.receive(fixture);
  return { runtime, client, socket };
}

describe('dashboard state and commands', () => {
  it.each(['ack-first', 'state-first'])('confirms boost intent with %s ordering without fabricating valve reports', order => {
    const { client, socket } = setup();
    const zone = snapshotSchema.parse(fixture).heating_zones[0]!;
    const valve = zone.trvs[0]!;
    const reported = valve.setpoint;
    const key = `valve:${valve.device}`;
    const deadline = 1_700_010_000_000;
    const commands: ControlCommand[] = [
      { kind: 'StartValveBoost', device: valve.device, duration_minutes: 30, temperature: 22 },
      { kind: 'SetValveBoostTarget', device: valve.device, temperature: 23.5 },
      { kind: 'CancelValveBoost', device: valve.device },
    ];
    for (const command of commands) {
      client.command(key, command);
      const request = socket.sent.at(-1)!;
      if (request.type !== 'Command') throw new Error('Expected command');
      const acknowledge = () => socket.receive({ type: 'CommandResult', request_id: request.request_id, error: null });
      const confirm = () => {
        if (command.kind === 'StartValveBoost' || command.kind === 'SetValveBoostTarget') {
          valve.boost = { temperature: command.temperature, ends_at_epoch_ms: deadline, remaining_ms: 10_000 };
        } else valve.boost = null;
        socket.receive({ type: 'Entity', kind: 'HeatingZone', data: zone });
      };
      if (order === 'ack-first') { acknowledge(); confirm(); } else { confirm(); acknowledge(); }
      expect(client.getSnapshot().commands.has(key)).toBe(false);
      expect(client.getSnapshot().heating[0]!.value.trvs[0]!.setpoint).toBe(reported);
      expect(client.getSnapshot().heating[0]!.value.trvs[0]!.boost).toEqual(valve.boost);
    }
    client.destroy();
  });

  it('keeps a boost on failed cancellation and resynchronizes expiry without replaying commands', () => {
    const { runtime, client, socket } = setup();
    const zone = snapshotSchema.parse(fixture).heating_zones[0]!;
    const valve = zone.trvs[0]!;
    valve.boost = { temperature: 22, ends_at_epoch_ms: 1_700_010_000_000, remaining_ms: 1_800_000 };
    socket.receive({ type: 'Entity', kind: 'HeatingZone', data: zone });
    const key = `valve:${valve.device}`;
    client.command(key, { kind: 'CancelValveBoost', device: valve.device });
    const request = socket.sent.at(-1)!;
    if (request.type !== 'Command') throw new Error('Expected command');
    socket.receive({ type: 'CommandResult', request_id: request.request_id, error: 'Could not save boost' });
    expect(client.getSnapshot().heating[0]!.value.trvs[0]!.boost).toEqual(valve.boost);
    expect(client.getSnapshot().commands.get(key)!.state).toBe('error');
    socket.close(1006, 'lost');
    runtime.advance(1000);
    const replacement = runtime.latest(); replacement.open(); replacement.pong();
    replacement.receive(fixture);
    expect(client.getSnapshot().heating[0]!.value.trvs[0]!.boost).toBeNull();
    expect(replacement.sent.some(message => message.type === 'Command')).toBe(false);
    client.destroy();
  });

  it.each(['ack-first', 'state-first'])('confirms a saved valve demand setting with %s ordering', order => {
    const { client, socket } = setup();
    const zone = snapshotSchema.parse(fixture).heating_zones[0]!;
    const valve = zone.trvs[0]!;
    const key = `valve:${valve.device}`;
    client.command(key, { kind: 'SetHeatDemandEnabled', device: valve.device, enabled: false });
    const request = socket.sent.at(-1)!;
    if (request.type !== 'Command') throw new Error('Expected command');
    expect(client.getSnapshot().heating[0]!.value.trvs[0]!.heat_demand_enabled).toBe(true);
    valve.heat_demand_enabled = false;
    const acknowledge = () => socket.receive({ type: 'CommandResult', request_id: request.request_id, error: null });
    const confirm = () => socket.receive({ type: 'Entity', kind: 'HeatingZone', data: zone });
    if (order === 'ack-first') { acknowledge(); confirm(); } else { confirm(); acknowledge(); }
    expect(client.getSnapshot().commands.has(key)).toBe(false);
    expect(client.getSnapshot().heating[0]!.value.trvs[0]!.heat_demand_enabled).toBe(false);
    expect(client.getSnapshot().heating[0]!.value.trvs[0]!.running_state).toBe('heat');
    client.destroy();
  });

  it('correlates energy history requests and preserves recorded data across disconnects', () => {
    const { client, socket } = setup();
    client.loadHeatingEnergy();
    const request = socket.sent.at(-1)!;
    if (request.type !== 'GetHeatingEnergyHistory') throw new Error('Expected energy history request');
    const response = { type: 'HeatingEnergyHistory', request_id: request.request_id, from_epoch_ms: 0, to_epoch_ms: 86400_000, points: [], error: null };
    socket.receive({ ...response, request_id: 'unrelated' });
    expect(client.getSnapshot().heatingEnergy.loading).toBe(true);
    socket.receive(response);
    expect(client.getSnapshot().heatingEnergy).toEqual({ data: response, loading: false, error: null });
    client.loadHeatingEnergy();
    socket.close(1006, 'lost');
    expect(client.getSnapshot().heatingEnergy.data).toEqual(response);
    expect(client.getSnapshot().heatingEnergy.error).toContain('connection');
    client.destroy();
  });
  it('updates the last motion report independently of current sensor state', () => {
    const { client, socket } = setup();
    const room = structuredClone(fixture.rooms[0]!);
    const sensor = room.motion_rules[0]!.sensors[0]!;
    sensor.last_event = { timestamp_epoch_ms: 1700000012345, kind: 'clear' };
    socket.receive({ type: 'Entity', kind: 'Room', data: room });
    const updated = client.getSnapshot().rooms[0]!.value.motion_rules[0]!.sensors[0]!;
    expect(updated.occupied).toBe(true);
    expect(updated.last_event).toEqual(sensor.last_event);
    client.destroy();
  });
  it.each(['ack-first', 'state-first'])('confirms a persisted motion setting with %s ordering without a device report', order => {
    const { client, socket } = setup();
    client.command('room:ensuite', { kind: 'SetMotionEnabled', room: 'ensuite', enabled: false });
    const request = socket.sent.at(-1)!;
    if (request.type !== 'Command') throw new Error('Expected a command');
    expect(client.getSnapshot().rooms[0]!.value.motion_enabled).toBe(true);
    const acknowledge = () => socket.receive({ type: 'CommandResult', request_id: request.request_id, error: null });
    const confirm = () => socket.receive({ type: 'Entity', kind: 'Room', data: {
      ...fixture.rooms[0], motion_enabled: false, target: { phase: 'unset', owner: '', since_ago_ms: null },
    } });
    if (order === 'ack-first') { acknowledge(); confirm(); }
    else { confirm(); acknowledge(); }
    expect(client.getSnapshot().commands.has('room:ensuite')).toBe(false);
    expect(client.getSnapshot().rooms[0]!.value.motion_enabled).toBe(false);
    expect(client.getSnapshot().rooms[0]!.value.actual_value).toBe('on');
    client.destroy();
  });
  it('keeps the saved motion setting on rejection and restores it from a reconnect snapshot', () => {
    const { client, socket, runtime } = setup();
    client.command('room:ensuite', { kind: 'SetMotionEnabled', room: 'ensuite', enabled: false });
    const request = socket.sent.at(-1)!;
    if (request.type !== 'Command') throw new Error('Expected a command');
    socket.receive({ type: 'CommandResult', request_id: request.request_id, error: 'Could not save motion setting' });
    expect(client.getSnapshot().rooms[0]!.value.motion_enabled).toBe(true);
    expect(client.getSnapshot().commands.get('room:ensuite')!.state).toBe('error');
    socket.close(1006, 'lost');
    runtime.advance(1000);
    const replacement = runtime.latest(); replacement.open(); replacement.pong();
    replacement.receive({ ...fixture, rooms: [{ ...fixture.rooms[0], motion_enabled: false }] });
    expect(client.getSnapshot().rooms[0]!.value.motion_enabled).toBe(false);
    expect(replacement.sent.some(message => message.type === 'Command')).toBe(false);
    client.destroy();
  });
  it('handles a snapshot send failure without throwing out of the socket handler', () => {
    const runtime = new TestRuntime();
    const client = new DashboardClient(runtime);
    client.start();
    const socket = runtime.latest(); socket.open();
    socket.send = () => { throw new Error('send failed'); };
    expect(() => socket.pong()).not.toThrow();
    expect(client.getSnapshot().ready).toBe(false);
    expect(client.getSnapshot().health.lastClose!.reason).toBe('Send failed');
    client.destroy();
  });
  it('parses a complete snapshot while retaining unknown and zero values', () => {
    const snapshot = snapshotSchema.parse(fixture);
    expect(snapshot.heating_zones[0]!.trvs[1]!.battery).toBe(0);
    expect(snapshot.lights[1]!.actual_value).toBeUndefined();
  });
  it('sends an OFF command, shows acknowledgement, and waits for actual state', () => {
    const { client, socket } = setup();
    client.command('room:ensuite', { kind: 'SetRoomOff', room: 'ensuite' });
    const command = socket.sent.at(-1)!;
    expect(command.type).toBe('Command');
    if (command.type !== 'Command') throw new Error('Expected a command');
    expect(command.command).toEqual({ kind: 'SetRoomOff', room: 'ensuite' });
    expect(client.getSnapshot().commands.get('room:ensuite')!.state).toBe('pending');
    socket.receive({ type: 'CommandResult', request_id: command.request_id, error: null });
    expect(client.getSnapshot().commands.get('room:ensuite')!.state).toBe('accepted');
    expect(client.getSnapshot().rooms[0]!.value.actual_value).toBe('on');
    socket.receive({ type: 'Entity', kind: 'Room', data: { ...fixture.rooms[0], actual_value: 'off', physically_on: false, target_value: { kind: 'off' } } });
    expect(client.getSnapshot().rooms[0]!.value.actual_value).toBe('off');
    expect(client.getSnapshot().commands.has('room:ensuite')).toBe(false);
    client.destroy();
  });
  it.each(['ack-first', 'confirmation-first'])('dismisses a matching confirmed scene with %s ordering', order => {
    const { client, socket } = setup();
    client.command('room:ensuite', { kind: 'RecallScene', room: 'ensuite', scene_id: 2 });
    const request = socket.sent.at(-1)!;
    if (request.type !== 'Command') throw new Error('Expected a command');
    const acknowledge = () => socket.receive({ type: 'CommandResult', request_id: request.request_id, error: null });
    const confirm = () => socket.receive({ type: 'Entity', kind: 'Room', data: {
      ...fixture.rooms[0], target_value: { kind: 'on', scene_id: 2, cycle_idx: 0 },
      target: { phase: 'confirmed', owner: 'webui', since_ago_ms: 0 },
    } });
    if (order === 'ack-first') {
      acknowledge();
      expect(client.getSnapshot().commands.get('room:ensuite')!.state).toBe('accepted');
      confirm();
    } else {
      confirm();
      expect(client.getSnapshot().commands.get('room:ensuite')!.state).toBe('pending');
      acknowledge();
    }
    expect(client.getSnapshot().commands.has('room:ensuite')).toBe(false);
    client.destroy();
  });
  it('keeps acknowledgement for an unconfirmed target or a different confirmed scene', () => {
    const { client, socket } = setup();
    client.command('room:ensuite', { kind: 'RecallScene', room: 'ensuite', scene_id: 2 });
    const request = socket.sent.at(-1)!;
    if (request.type !== 'Command') throw new Error('Expected a command');
    socket.receive({ type: 'CommandResult', request_id: request.request_id, error: null });
    for (const [phase, scene_id] of [['commanded', 2], ['stale', 2], ['confirmed', 3]] as const) {
      socket.receive({ type: 'Entity', kind: 'Room', data: {
        ...fixture.rooms[0], target_value: { kind: 'on', scene_id, cycle_idx: 0 },
        target: { phase, owner: 'webui', since_ago_ms: 0 },
      } });
      expect(client.getSnapshot().commands.get('room:ensuite')!.state).toBe('accepted');
    }
    client.destroy();
  });
  it.each([false, true])('dismisses plug power %s after a confirming snapshot, without reusing the old confirmation', on => {
    const { client, socket } = setup();
    const command: ControlCommand = { kind: 'SetPlugPower', device: 'sonoff-p-printer', on };
    client.command('plug:printer', command);
    const request = socket.sent.at(-1)!;
    if (request.type !== 'Command') throw new Error('Expected a command');
    socket.receive({ type: 'CommandResult', request_id: request.request_id, error: null });
    expect(client.getSnapshot().commands.get('plug:printer')!.state).toBe('accepted');
    socket.receive({ ...fixture, plugs: [{ ...fixture.plugs[0], target_value: on ? 'on' : 'off' }] });
    expect(client.getSnapshot().commands.has('plug:printer')).toBe(false);
    client.destroy();
  });
  it('surfaces rejection and timeout without replaying a command', () => {
    const { client, socket, runtime } = setup();
    client.command('plug:printer', { kind: 'SetPlugPower', device: 'sonoff-p-printer', on: false });
    const message = socket.sent.at(-1)!;
    if (message.type !== 'Command') throw new Error('Expected a command');
    socket.receive({ type: 'CommandResult', request_id: message.request_id, error: 'Unknown plug' });
    socket.receive({ ...fixture, plugs: [{ ...fixture.plugs[0], target_value: 'off' }] });
    expect(client.getSnapshot().commands.get('plug:printer')!.message).toBe('Unknown plug');
    client.command('plug:printer', { kind: 'SetPlugPower', device: 'sonoff-p-printer', on: false });
    runtime.advance(8000);
    socket.receive({ ...fixture, plugs: [{ ...fixture.plugs[0], target_value: 'off' }] });
    expect(client.getSnapshot().commands.get('plug:printer')!.state).toBe('error');
    expect(socket.sent.filter(message => message.type === 'Command')).toHaveLength(2);
    client.destroy();
  });
  it('requires a fresh snapshot after reconnecting and never replays pending commands', () => {
    const { client, socket, runtime } = setup();
    client.command('room:ensuite', { kind: 'SetRoomOff', room: 'ensuite' });
    socket.close(1006, 'lost');
    expect(client.getSnapshot().ready).toBe(false);
    expect(client.getSnapshot().commands.get('room:ensuite')!.state).toBe('error');
    runtime.advance(1000);
    const replacement = runtime.latest(); replacement.open(); replacement.pong();
    expect(client.getSnapshot().ready).toBe(false);
    expect(replacement.sent.some(message => message.type === 'GetState')).toBe(true);
    expect(replacement.sent.some(message => message.type === 'Command')).toBe(false);
    replacement.receive(fixture);
    expect(client.getSnapshot().ready).toBe(true);
    client.destroy();
  });
  it('bounds concurrent history queries and matches responses by request and valve', () => {
    const { client, socket, runtime } = setup();
    for (const device of ['a', 'b', 'c']) client.loadHistory(device);
    const queries = socket.sent.filter(message => message.type === 'GetValveHistory');
    expect(queries).toHaveLength(2);
    const first = queries[0]!;
    const response = { type: 'ValveHistory', request_id: first.request_id, device: first.device,
      from_epoch_ms: runtime.now() - 86400_000, to_epoch_ms: runtime.now(), points: [], error: null };
    socket.receive({ ...response, device: 'wrong' });
    expect(client.getSnapshot().histories.get('a')!.loading).toBe(true);
    socket.receive(response);
    expect(client.getSnapshot().histories.get('a')!.loading).toBe(false);
    expect(socket.sent.filter(message => message.type === 'GetValveHistory')).toHaveLength(3);
    client.destroy();
    expect(runtime.timers.size).toBe(0);
  });
  it('stores plug power history separately from valve history', () => {
    const { client, socket, runtime } = setup();
    client.loadPlugPowerHistory('sonoff-p-printer');
    const request = socket.sent.at(-1)!;
    if (request.type !== 'GetPlugPowerHistory') throw new Error('Expected a plug power history query');
    socket.receive({
      type: 'PlugPowerHistory', request_id: request.request_id, device: request.device,
      from_epoch_ms: runtime.now() - 86400_000, to_epoch_ms: runtime.now(),
      points: [{ timestamp_epoch_ms: runtime.now(), power_watts: 70, freshness: 'fresh' }],
      estimated_energy_kwh: 1.68, energy_observed_ms: 60_000, error: null,
    });
    expect(client.getSnapshot().plugHistories.get(request.device)!.data!.estimated_energy_kwh).toBe(1.68);
    expect(client.getSnapshot().histories.has(request.device)).toBe(false);
    client.destroy();
  });
  it.each([null, 0])('retains an energy estimate of %s without confusing unknown and zero', estimated_energy_kwh => {
    const { client, socket, runtime } = setup();
    client.loadPlugPowerHistory('sonoff-p-printer');
    const request = socket.sent.at(-1)!;
    if (request.type !== 'GetPlugPowerHistory') throw new Error('Expected a plug power history query');
    socket.receive({
      type: 'PlugPowerHistory', request_id: request.request_id, device: request.device,
      from_epoch_ms: runtime.now() - 86400_000, to_epoch_ms: runtime.now(), points: [],
      estimated_energy_kwh, energy_observed_ms: estimated_energy_kwh === null ? 0 : 60_000, error: null,
    });
    const history = client.getSnapshot().plugHistories.get(request.device)!;
    expect(history.loading).toBe(false);
    expect(history.data).not.toBeNull();
    expect(history.data!.estimated_energy_kwh).toBe(estimated_energy_kwh);
    client.destroy();
  });

  it('parses heat_pump_meter when present on StateSnapshot and defaults to null when omitted', () => {
    const { client, socket } = setup();
    expect(client.getSnapshot().heatPumpMeter).toBeNull();
    const meter = {
      device: 'nodon-mtr-heat-pump', power_watts: 144.5, energy_kwh: 1234.5,
      power_freshness: 'fresh', energy_freshness: 'fresh',
    };
    socket.receive({ ...fixture, heat_pump_meter: meter });
    expect(client.getSnapshot().heatPumpMeter).toEqual(meter);
    client.destroy();
  });

  it('streams EventLog entries newest-first and deduplicates by sequence number', () => {
    const { client, socket } = setup();
    const first = {
      type: 'EventLog', seq: 10, timestamp_epoch_ms: 1700000001000,
      event_summary: 'tap press on hue-ts-kitchen',
      decisions: ['kitchen: recall scene 1'],
      actions_emitted: [{ target: 'hue-lz-kitchen', target_kind: 'group', payload_json: '{"scene_recall":1}' }],
      involved_entities: ['kitchen', 'hue-lz-kitchen'],
    };
    const second = {
      type: 'EventLog', seq: 11, timestamp_epoch_ms: 1700000002000,
      event_summary: 'motion clear on hue-ms-ensuite',
      decisions: [], actions_emitted: [],
    };
    socket.receive(first);
    socket.receive(second);
    socket.receive(first);
    const events = client.getSnapshot().recentEvents;
    expect(events.map(e => e.seq)).toEqual([10, 11]);
    expect(events[1]!.involved_entities).toEqual([]);
    client.destroy();
  });

  it('requests, paginates, and times out per-entity decision logs', () => {
    const { client, socket, runtime } = setup();
    client.loadEntityLog('ensuite', { limit: 20 });
    expect(socket.sent.at(-1)).toEqual({ type: 'GetEntityLog', entity: 'ensuite', limit: 20 });
    expect(client.getSnapshot().entityLogs.get('ensuite')!.loading).toBe(true);

    socket.receive({
      type: 'EntityLog', entity: 'ensuite', has_more: true,
      entries: [
        { id: 5, timestamp_epoch_ms: 1700000005000, event_summary: 'newest', decisions: ['d1'], actions_emitted: [] },
        { id: 4, timestamp_epoch_ms: 1700000004000, event_summary: 'older', decisions: [], actions_emitted: [] },
      ],
    });
    const firstPage = client.getSnapshot().entityLogs.get('ensuite')!;
    expect(firstPage.loading).toBe(false);
    expect(firstPage.hasMore).toBe(true);
    expect(firstPage.entries.map(e => e.id)).toEqual([5, 4]);

    client.loadEntityLog('ensuite', { beforeTsMs: 1700000004000, limit: 20 });
    expect(socket.sent.at(-1)).toEqual({ type: 'GetEntityLog', entity: 'ensuite', before_ts_ms: 1700000004000, limit: 20 });
    socket.receive({
      type: 'EntityLog', entity: 'ensuite', has_more: false,
      entries: [
        { id: 4, timestamp_epoch_ms: 1700000004000, event_summary: 'older', decisions: [], actions_emitted: [] },
        { id: 3, timestamp_epoch_ms: 1700000003000, event_summary: 'oldest', decisions: [], actions_emitted: [] },
      ],
    });
    const merged = client.getSnapshot().entityLogs.get('ensuite')!;
    expect(merged.hasMore).toBe(false);
    expect(merged.entries.map(e => e.id)).toEqual([5, 4, 3]);

    client.loadEntityLog('kitchen');
    runtime.advance(10_000);
    expect(client.getSnapshot().entityLogs.get('kitchen')!.loading).toBe(false);
    expect(client.getSnapshot().entityLogs.get('kitchen')!.error).toContain('timed out');
    client.destroy();
    expect(runtime.timers.size).toBe(0);
  });
});
