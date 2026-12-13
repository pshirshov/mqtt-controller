import { describe, expect, it } from 'vitest';
import type { Plug, Room, Valve } from './protocol';
import {
  approxSolarTimes,
  buildKillSwitchCards,
  buildLightGroupRows,
  buildPlugTimelineRows,
  heatingTempAtMinute,
  heatingTempColor,
  resolveSlotSegments,
  resolveTimeExprMinutes,
  splitMinuteInterval,
  valveDaySegments,
  valveLiveTemp,
  weekdayFromDate,
  type SolarTimes,
} from './scheduleViz';
import type { Timed } from './store';

const SOLAR: SolarTimes = {
  sunriseMin: 7 * 60 + 30, // 07:30
  sunsetMin: 17 * 60 + 15, // 17:15
  approximate: true,
};

function makeValve(overrides: Partial<Valve> = {}): Valve {
  return {
    heat_demand_enabled: true,
    boost: null,
    device: 'sonoff-trv-living-room',
    local_temperature: 20.1,
    remote_temperature: null,
    setpoint: 19.5,
    pi_heating_demand: 20,
    battery: 85,
    running_state: 'idle',
    inhibited: false,
    forced: false,
    schedule: 'living',
    schedule_summary: '',
    target_value: { kind: 'setpoint', temperature: 20 },
    schedule_override: false,
    schedule_plan: null,
    ...overrides,
  };
}

function makeRoom(overrides: Partial<Room> = {}): Room {
  return {
    name: 'kitchen',
    group_name: 'hue-lz-kitchen',
    room: 'kitchen',
    physically_on: false,
    motion_owned: false,
    motion_enabled: true,
    motion_active_sensors: [],
    active_slot: 'day',
    scene_ids: [1],
    cycle_idx: 0,
    switches: [],
    lights: [{ device: 'hue-l-kitchen-1' }],
    motion_rules: [],
    schedule: { slots: [], available_scenes: [], overridden: false },
    members: [],
    switch_steps: {},
    timed_actions: [],
    ...overrides,
  };
}

function makePlug(overrides: Partial<Plug> = {}): Plug {
  return {
    exclude_from_totals: false,
    device: 'sonoff-p-workstation',
    display_name: 'Workstation',
    room: 'office',
    on: true,
    power_watts: 42.5,
    power_actual: null,
    idle_since_ago_ms: null,
    kill_switch_holdoff_secs: null,
    kill_switch_rules: [],
    linked_switches: [],
    schedule: { timed_actions: [], kill_switch: null, overridden: false, power_metered: true },
    ...overrides,
  };
}

describe('resolveTimeExprMinutes', () => {
  it('resolves fixed times, solar offsets, and min/max expressions', () => {
    expect(resolveTimeExprMinutes('00:00', SOLAR)).toBe(0);
    expect(resolveTimeExprMinutes('06:30', SOLAR)).toBe(390);
    expect(resolveTimeExprMinutes('24:00', SOLAR)).toBe(1440);
    expect(resolveTimeExprMinutes('sunrise', SOLAR)).toBe(450);
    expect(resolveTimeExprMinutes('sunrise+00:45', SOLAR)).toBe(495);
    expect(resolveTimeExprMinutes('sunset-00:30', SOLAR)).toBe(1005);
    expect(resolveTimeExprMinutes('min(sunrise+01:00, 08:00)', SOLAR)).toBe(480);
    expect(resolveTimeExprMinutes('max(sunset, 18:30)', SOLAR)).toBe(1110);
    expect(resolveTimeExprMinutes('min(sunset+00:15, max(sunrise, 16:00))', SOLAR)).toBe(960);
  });

  it('clamps solar offsets to day boundaries and rejects invalid expressions', () => {
    expect(resolveTimeExprMinutes('sunrise-10:00', SOLAR)).toBe(0);
    expect(resolveTimeExprMinutes('sunset+10:00', SOLAR)).toBe(1440);
    expect(resolveTimeExprMinutes('25:00', SOLAR)).toBeNull();
    expect(resolveTimeExprMinutes('08:75', SOLAR)).toBeNull();
    expect(resolveTimeExprMinutes('sunrise+00:99', SOLAR)).toBeNull();
    expect(resolveTimeExprMinutes('midnight', SOLAR)).toBeNull();
    expect(resolveTimeExprMinutes('', SOLAR)).toBeNull();
  });

  it('computes seasonal approximate solar times with longer summer days than winter days', () => {
    const winter = approxSolarTimes(new Date(2026, 11, 21), 51.5);
    const summer = approxSolarTimes(new Date(2026, 5, 21), 51.5);
    expect(winter.approximate).toBe(true);
    expect(summer.sunriseMin).toBeLessThan(winter.sunriseMin);
    expect(summer.sunsetMin).toBeGreaterThan(winter.sunsetMin);
  });
});

describe('overnight wrap-around slot splitting', () => {
  it('splits 23:00 -> 05:00 cleanly into [23:00, 24:00] and [00:00, 05:00]', () => {
    expect(splitMinuteInterval(23 * 60, 5 * 60)).toEqual([
      [1380, 1440],
      [0, 300],
    ]);
  });

  it('handles midnight edge boundaries without degenerate zero-width intervals', () => {
    expect(splitMinuteInterval(23 * 60, 0)).toEqual([[1380, 1440]]);
    expect(splitMinuteInterval(1440, 6 * 60)).toEqual([[0, 360]]);
    expect(splitMinuteInterval(0, 1440)).toEqual([[0, 1440]]);
    expect(splitMinuteInterval(360, 360, false)).toEqual([]);
    expect(splitMinuteInterval(360, 360, true)).toEqual([[0, 1440]]);
  });

  it('resolves wrapped night slots and human-readable scene labels sorted by time of day', () => {
    const segments = resolveSlotSegments(
      [
        { name: 'day', from: '05:00', to: 'sunset', scene_ids: [2] },
        { name: 'evening', from: 'sunset', to: '23:00', scene_ids: [3] },
        { name: 'night', from: '23:00', to: '05:00', scene_ids: [1] },
      ],
      SOLAR,
      [
        { id: 1, name: 'dim' },
        { id: 2, name: 'bright' },
        { id: 3, name: 'cozy' },
      ],
    );

    expect(segments.map(s => [s.slotName, s.startMin, s.endMin])).toEqual([
      ['night', 0, 300],
      ['day', 300, 1035],
      ['evening', 1035, 1380],
      ['night', 1380, 1440],
    ]);
    expect(segments[0]!.displayLabel).toBe('Night · Dim');
    expect(segments[0]!.usesSolar).toBe(false);
    expect(segments[1]!.displayLabel).toBe('Day · Bright');
    expect(segments[1]!.usesSolar).toBe(true);
    expect(segments[2]!.displayLabel).toBe('Evening · Cozy');
  });
});

describe('heating schedule bands and lookup', () => {
  it('maps temperatures to the 4 distinct visual color bands', () => {
    expect(heatingTempColor(15)).toBe('#3b6fa0');
    expect(heatingTempColor(16.5)).toBe('#3b6fa0');
    expect(heatingTempColor(17)).toBe('#2b8a78');
    expect(heatingTempColor(18.5)).toBe('#2b8a78');
    expect(heatingTempColor(19)).toBe('#d48a1f');
    expect(heatingTempColor(20.5)).toBe('#d48a1f');
    expect(heatingTempColor(21)).toBe('#c94c2e');
  });

  it('looks up the scheduled heating target at any minute including boundaries', () => {
    const valve = makeValve({
      schedule_plan: {
        days: {
          monday: [
            { start: '00:00', end: '07:00', temperature: 17 },
            { start: '07:00', end: '22:30', temperature: 20.5 },
            { start: '22:30', end: '24:00', temperature: 17.5 },
          ],
          tuesday: [],
          wednesday: [],
          thursday: [],
          friday: [],
          saturday: [],
          sunday: [],
        },
      },
    });

    const segments = valveDaySegments(valve, 'monday');
    expect(segments).toHaveLength(3);
    expect(segments.every(s => !s.fallback)).toBe(true);

    expect(heatingTempAtMinute(segments, 0)?.temperature).toBe(17);
    expect(heatingTempAtMinute(segments, 6 * 60 + 59)?.temperature).toBe(17);
    expect(heatingTempAtMinute(segments, 7 * 60)?.temperature).toBe(20.5);
    expect(heatingTempAtMinute(segments, 22 * 60 + 30)?.temperature).toBe(17.5);
    expect(heatingTempAtMinute(segments, 23 * 60 + 59)?.temperature).toBe(17.5);
    expect(heatingTempAtMinute(segments, 24 * 60)?.temperature).toBe(17.5);
  });

  it('falls back cleanly when schedule_plan is null or missing', () => {
    const withTargetSetpoint = makeValve({
      schedule_plan: null,
      setpoint: 18,
      target_value: { kind: 'setpoint', temperature: 21 },
    });
    const segsFromTarget = valveDaySegments(withTargetSetpoint, 'wednesday');
    expect(segsFromTarget).toHaveLength(1);
    expect(segsFromTarget[0]).toMatchObject({
      startMin: 0,
      endMin: 1440,
      temperature: 21,
      fallback: true,
    });
    expect(heatingTempAtMinute(segsFromTarget, 720)?.temperature).toBe(21);

    const withLocalSetpointOnly = makeValve({
      schedule_plan: null,
      setpoint: 18.5,
      target_value: { kind: 'inhibited' },
    });
    const segsFromSetpoint = valveDaySegments(withLocalSetpointOnly, 'wednesday');
    expect(segsFromSetpoint).toHaveLength(1);
    expect(segsFromSetpoint[0]!.temperature).toBe(18.5);
    expect(segsFromSetpoint[0]!.fallback).toBe(true);

    const withNeither = makeValve({
      schedule_plan: null,
      setpoint: null,
      target_value: null,
    });
    const emptySegs = valveDaySegments(withNeither, 'wednesday');
    expect(emptySegs).toEqual([]);
    expect(heatingTempAtMinute(emptySegs, 720)).toBeNull();
  });

  it('prefers remote aggregate temperature over local temperature', () => {
    const remoteValve = makeValve({
      local_temperature: 19.2,
      remote_temperature: {
        policy: 'average',
        aggregate_temperature: 21.4,
        sources: [],
      },
    });
    expect(valveLiveTemp(remoteValve)).toBe(21.4);

    const localOnlyValve = makeValve({
      local_temperature: 19.2,
      remote_temperature: {
        policy: 'average',
        aggregate_temperature: null,
        sources: [],
      },
    });
    expect(valveLiveTemp(localOnlyValve)).toBe(19.2);
  });

  it('maps Date weekdays to controller schedule day keys', () => {
    // 2026-12-13 is a Sunday, 2026-12-14 is a Monday
    expect(weekdayFromDate(new Date(2026, 11, 13))).toBe('sunday');
    expect(weekdayFromDate(new Date(2026, 11, 14))).toBe('monday');
    expect(weekdayFromDate(new Date(2026, 11, 19))).toBe('saturday');
  });
});

describe('lighting and plug visualization builders', () => {
  it('builds lighting rows only for scheduled, motion-controlled, or timed rooms', () => {
    const rooms: Timed<Room>[] = [
      { value: makeRoom({ name: 'unscheduled' }), receivedAt: 1000 },
      {
        value: makeRoom({
          name: 'ensuite',
          motion_enabled: true,
          motion_rules: [
            {
              name: 'ensuite-motion',
              mode: 'on-off',
              active_slot: 'evening',
              targets: [],
              session_targets: [],
              max_illuminance: 40,
              off_cooldown_secs: 60,
              cooldown_remaining_secs: null,
              sensors: [],
              schedule: { slots: [], available_scenes: [], overridden: false },
            },
          ],
          schedule: {
            slots: [
              { name: 'night', from: '23:00', to: '06:30', scene_ids: [1] },
              { name: 'day', from: '06:30', to: '23:00', scene_ids: [2] },
            ],
            available_scenes: [
              { id: 1, name: 'dim' },
              { id: 2, name: 'bright' },
            ],
            overridden: false,
          },
          timed_actions: [
            { binding: 'ensuite-off', time: '23:30', action: 'turn_off → ensuite', overridden: false },
          ],
        }),
        receivedAt: 1000,
      },
    ];

    const rows = buildLightGroupRows(rooms, SOLAR);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.name).toBe('ensuite');
    expect(rows[0]!.motionBadge).toBe('Motion ≤40lx');
    expect(rows[0]!.pins).toHaveLength(1);
    expect(rows[0]!.pins[0]!.minute).toBe(23 * 60 + 30);
    expect(rows[0]!.segments.map(s => [s.startMin, s.endMin])).toEqual([
      [0, 390],
      [390, 1380],
      [1380, 1440],
    ]);
  });

  it('builds plug timed action rows and kill-switch cards with live idle progression', () => {
    const receivedAt = 1_000_000;
    const now = receivedAt + 120_000; // +2m elapsed since snapshot
    const plugs: Timed<Plug>[] = [
      {
        receivedAt,
        value: makePlug({
          device: 'sonoff-p-hot-tap',
          display_name: 'Hot tap',
          schedule: {
            timed_actions: [
              { time: '06:30', action: 'on' },
              { time: 'sunset+01:00', action: 'off' },
            ],
            kill_switch: null,
            overridden: false,
            power_metered: true,
          },
          kill_switch_rules: [
            {
              rule_name: 'hot-tap-idle',
              state: 'idle',
              threshold_watts: 10,
              holdoff_secs: 1800,
              idle_since_ago_ms: 600_000, // 10m at snapshot + 2m elapsed = 12m
              overridden: false,
            },
          ],
        }),
      },
      {
        receivedAt,
        value: makePlug({
          device: 'sonoff-p-printer',
          display_name: '3D printer',
          power_watts: 0,
          actual_value: { on: false, power: 0 },
          schedule: {
            timed_actions: [],
            kill_switch: { threshold_watts: 12, holdoff_secs: 120 },
            overridden: true,
            power_metered: true,
          },
          kill_switch_rules: [],
        }),
      },
    ];

    const timeline = buildPlugTimelineRows(plugs, SOLAR);
    expect(timeline).toHaveLength(1);
    expect(timeline[0]!.events.map(e => [e.minute, e.pillText])).toEqual([
      [390, '06:30 ON'],
      [1095, '18:15 OFF'],
    ]);

    const cards = buildKillSwitchCards(plugs, now);
    expect(cards).toHaveLength(2);
    expect(cards[0]).toMatchObject({
      plugName: 'Hot tap',
      stateLabel: 'Idle 12m / 30m',
      tone: 'warn',
      thresholdWatts: 10,
      holdoffText: '30m',
    });
    expect(cards[1]).toMatchObject({
      plugName: '3D printer',
      stateLabel: 'Inactive',
      tone: '',
      thresholdWatts: 12,
      holdoffText: '2m',
      overridden: true,
    });
  });
});
