import { describeAction } from './AutomationRows';
import { duration, label } from './format';
import type {
  Plug,
  PlugAction,
  Room,
  SceneOption,
  SlotPlan,
  Valve,
} from './protocol';
import type { Timed } from './store';
import { MINUTES_PER_DAY, fixedMinutes, formatMinutes } from './timeExpression';

export const SCHEDULE_DAYS = [
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
] as const;

export type ScheduleDay = (typeof SCHEDULE_DAYS)[number];

export const DAY_SHORT_LABELS: Record<ScheduleDay, string> = {
  monday: 'Mon',
  tuesday: 'Tue',
  wednesday: 'Wed',
  thursday: 'Thu',
  friday: 'Fri',
  saturday: 'Sat',
  sunday: 'Sun',
};

export const DAY_FULL_LABELS: Record<ScheduleDay, string> = {
  monday: 'Monday',
  tuesday: 'Tuesday',
  wednesday: 'Wednesday',
  thursday: 'Thursday',
  friday: 'Friday',
  saturday: 'Saturday',
  sunday: 'Sunday',
};

const JS_DAY_TO_SCHEDULE_DAY: readonly ScheduleDay[] = [
  'sunday',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
];

export function weekdayFromDate(date: Date): ScheduleDay {
  return JS_DAY_TO_SCHEDULE_DAY[date.getDay()] ?? 'monday';
}

export function currentMinuteOfDay(date: Date): number {
  return Math.max(0, Math.min(MINUTES_PER_DAY, date.getHours() * 60 + date.getMinutes()));
}

export function formatClockMinutes(minutes: number): string {
  const clamped = Math.max(0, Math.min(MINUTES_PER_DAY, Math.round(minutes)));
  if (clamped === MINUTES_PER_DAY) return '24:00';
  return formatMinutes(clamped);
}

// ==================== SOLAR & TIME EXPRESSIONS ====================

export interface SolarTimes {
  sunriseMin: number;
  sunsetMin: number;
  approximate: boolean;
}

const DEFAULT_SOLAR_LATITUDE_DEG = 51.5;

/**
 * Seasonal approximate local sunrise/sunset in minutes since midnight.
 * Used only for visual placement when controller solar coordinates are not exposed in the snapshot.
 */
export function approxSolarTimes(date: Date, latitudeDeg = DEFAULT_SOLAR_LATITUDE_DEG): SolarTimes {
  const startOfYear = new Date(date.getFullYear(), 0, 1);
  const dayOfYear = Math.floor((date.getTime() - startOfYear.getTime()) / 86_400_000) + 1;
  const rad = Math.PI / 180;
  const lat = Math.max(-65, Math.min(65, latitudeDeg)) * rad;
  const declination = -23.44 * rad * Math.cos(((2 * Math.PI) / 365) * (dayOfYear + 10));
  const cosH0 = (Math.sin(-0.833 * rad) - Math.sin(lat) * Math.sin(declination))
    / (Math.cos(lat) * Math.cos(declination));
  const clampedCos = Math.max(-1, Math.min(1, cosH0));
  const halfDayMinutes = (Math.acos(clampedCos) / rad) * 4;
  const solarNoon = 12 * 60;
  return {
    sunriseMin: Math.max(0, Math.min(MINUTES_PER_DAY, Math.round(solarNoon - halfDayMinutes))),
    sunsetMin: Math.max(0, Math.min(MINUTES_PER_DAY, Math.round(solarNoon + halfDayMinutes))),
    approximate: true,
  };
}

const SUN_EXPR = /^(sunrise|sunset)(?:([+-])(\d{2}):(\d{2}))?$/;

function splitTopLevelBinaryArgs(inner: string): [string, string] | null {
  let depth = 0;
  let commaIndex = -1;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth < 0) return null;
    } else if (ch === ',' && depth === 0) {
      if (commaIndex !== -1) return null;
      commaIndex = i;
    }
  }
  if (depth !== 0 || commaIndex === -1) return null;
  return [inner.slice(0, commaIndex), inner.slice(commaIndex + 1)];
}

export function isSolarExpression(expr: string): boolean {
  return /\b(?:sunrise|sunset)\b/.test(expr);
}

/**
 * Resolves a controller TimeExpr (`HH:MM`, `sunrise±HH:MM`, `sunset±HH:MM`,
 * `min(a, b)`, `max(a, b)`) into minutes since midnight `[0, 1440]`, or `null` if invalid.
 */
export function resolveTimeExprMinutes(expr: string, solar: SolarTimes): number | null {
  const trimmed = expr.trim();
  if (trimmed === '') return null;

  const fixed = fixedMinutes(trimmed);
  if (fixed !== null) return fixed;

  const sun = SUN_EXPR.exec(trimmed);
  if (sun !== null) {
    const base = sun[1] === 'sunrise' ? solar.sunriseMin : solar.sunsetMin;
    if (sun[2] === undefined) {
      return Math.max(0, Math.min(MINUTES_PER_DAY, Math.round(base)));
    }
    const offsetH = Number(sun[3]);
    const offsetM = Number(sun[4]);
    if (offsetM >= 60 || offsetH > 24) return null;
    const offset = (offsetH * 60 + offsetM) * (sun[2] === '-' ? -1 : 1);
    return Math.max(0, Math.min(MINUTES_PER_DAY, Math.round(base + offset)));
  }

  if ((trimmed.startsWith('min(') || trimmed.startsWith('max(')) && trimmed.endsWith(')')) {
    const op = trimmed.slice(0, 3);
    const args = splitTopLevelBinaryArgs(trimmed.slice(4, -1));
    if (args === null) return null;
    const left = resolveTimeExprMinutes(args[0], solar);
    const right = resolveTimeExprMinutes(args[1], solar);
    if (left === null || right === null) return null;
    return op === 'min' ? Math.min(left, right) : Math.max(left, right);
  }

  return null;
}

// ==================== HEATING SCHEDULE MATRIX ====================

export interface HeatingSegment {
  startMin: number;
  endMin: number;
  temperature: number;
  startLabel: string;
  endLabel: string;
  fallback: boolean;
}

export function heatingTempColor(temp: number): string {
  if (temp <= 16.5) return '#3b6fa0';
  if (temp <= 18.5) return '#2b8a78';
  if (temp <= 20.5) return '#d48a1f';
  return '#c94c2e';
}

export function valveLiveTemp(valve: Pick<Valve, 'remote_temperature' | 'local_temperature'>): number | null {
  return valve.remote_temperature?.aggregate_temperature ?? valve.local_temperature ?? null;
}

export function valveDaySegments(
  valve: Pick<Valve, 'schedule_plan' | 'setpoint' | 'target_value'>,
  day: ScheduleDay,
): HeatingSegment[] {
  const planRanges = valve.schedule_plan?.days[day];
  if (planRanges !== undefined && planRanges.length > 0) {
    const segments: HeatingSegment[] = [];
    for (const range of planRanges) {
      const startMin = fixedMinutes(range.start);
      const endMin = fixedMinutes(range.end);
      if (startMin === null || endMin === null || endMin <= startMin) continue;
      segments.push({
        startMin,
        endMin,
        temperature: range.temperature,
        startLabel: range.start,
        endLabel: range.end,
        fallback: false,
      });
    }
    if (segments.length > 0) {
      return segments.sort((a, b) => a.startMin - b.startMin);
    }
  }

  const fallbackTemp = valve.target_value?.kind === 'setpoint'
    ? valve.target_value.temperature
    : valve.setpoint;
  if (fallbackTemp !== null) {
    return [{
      startMin: 0,
      endMin: MINUTES_PER_DAY,
      temperature: fallbackTemp,
      startLabel: '00:00',
      endLabel: '24:00',
      fallback: true,
    }];
  }
  return [];
}

export function heatingTempAtMinute(
  segments: readonly HeatingSegment[],
  minute: number,
): HeatingSegment | null {
  if (segments.length === 0) return null;
  const clamped = Math.max(0, Math.min(MINUTES_PER_DAY, minute));
  if (clamped >= MINUTES_PER_DAY) {
    const atEnd = segments.find(seg => seg.endMin >= MINUTES_PER_DAY);
    return atEnd ?? segments.at(-1) ?? null;
  }
  return segments.find(seg => clamped >= seg.startMin && clamped < seg.endMin) ?? null;
}

// ==================== LIGHTING DAY-CYCLE TIMELINE ====================

export type LightSlotCategory = 'night' | 'morning' | 'day' | 'evening';

const SLOT_COLORS: Record<LightSlotCategory, string> = {
  night: '#334155',
  morning: '#d97706',
  day: '#1e7a4b',
  evening: '#6d4aff',
};

export interface LightSlotSegment {
  slotName: string;
  displayLabel: string;
  sceneNames: string[];
  rawFrom: string;
  rawTo: string;
  startMin: number;
  endMin: number;
  resolvedFromMin: number;
  resolvedToMin: number;
  usesSolar: boolean;
  category: LightSlotCategory;
  color: string;
}

export interface LightPin {
  binding: string;
  minute: number;
  rawTime: string;
  usesSolar: boolean;
  actionText: string;
  overridden: boolean;
}

export interface LightGroupRow {
  name: string;
  displayName: string;
  room: string;
  lightCount: number;
  activeSlot: string | null;
  motionBadge: string | null;
  motionDetail: string | null;
  slotsFromMotion: boolean;
  segments: LightSlotSegment[];
  pins: LightPin[];
}

export function slotCategoryAndColor(
  slotName: string,
  startMin: number,
  endMin: number,
): { category: LightSlotCategory; color: string } {
  const lower = slotName.toLowerCase();
  if (/(night|sleep|late|midnight)/.test(lower)) {
    return { category: 'night', color: SLOT_COLORS.night };
  }
  if (/(morning|dawn|wake|early)/.test(lower)) {
    return { category: 'morning', color: SLOT_COLORS.morning };
  }
  if (/(evening|dusk|sunset|cozy|relax|dinner|warm)/.test(lower)) {
    return { category: 'evening', color: SLOT_COLORS.evening };
  }
  if (/(day|afternoon|noon|bright|work)/.test(lower)) {
    return { category: 'day', color: SLOT_COLORS.day };
  }

  const mid = endMin > startMin
    ? (startMin + endMin) / 2
    : (((startMin + endMin + MINUTES_PER_DAY) / 2) % MINUTES_PER_DAY);
  if (mid < 5.5 * 60 || mid >= 22.5 * 60) return { category: 'night', color: SLOT_COLORS.night };
  if (mid < 10 * 60) return { category: 'morning', color: SLOT_COLORS.morning };
  if (mid < 17 * 60) return { category: 'day', color: SLOT_COLORS.day };
  return { category: 'evening', color: SLOT_COLORS.evening };
}

/**
 * Splits a `[startMin, endMin]` interval into 0, 1, or 2 non-empty intervals inside `[0, 1440]`.
 * Overnight wrap-around intervals (e.g. `23:00 → 05:00`) split into `[1380, 1440]` and `[0, 300]`.
 */
export function splitMinuteInterval(
  startMin: number,
  endMin: number,
  allowFullDayWhenEqual = false,
): Array<[number, number]> {
  const s = Math.max(0, Math.min(MINUTES_PER_DAY, startMin));
  const e = Math.max(0, Math.min(MINUTES_PER_DAY, endMin));
  if (s === e) {
    return allowFullDayWhenEqual ? [[0, MINUTES_PER_DAY]] : [];
  }
  if (s < e) {
    return [[s, e]];
  }
  const parts: Array<[number, number]> = [];
  if (s < MINUTES_PER_DAY) parts.push([s, MINUTES_PER_DAY]);
  if (e > 0) parts.push([0, e]);
  return parts;
}

function sceneNameForId(availableScenes: readonly SceneOption[], id: number): string {
  const found = availableScenes.find(opt => opt.id === id);
  if (found !== undefined && found.name.trim() !== '') {
    return found.name.replace(/^./, c => c.toUpperCase());
  }
  return `Scene ${id}`;
}

export function resolveSlotSegments(
  slots: readonly SlotPlan[],
  solar: SolarTimes,
  availableScenes: readonly SceneOption[],
): LightSlotSegment[] {
  const result: LightSlotSegment[] = [];
  const allowFullDay = slots.length === 1;

  for (const slot of slots) {
    const resolvedFromMin = resolveTimeExprMinutes(slot.from, solar);
    const resolvedToMin = resolveTimeExprMinutes(slot.to, solar);
    if (resolvedFromMin === null || resolvedToMin === null) continue;

    const parts = splitMinuteInterval(resolvedFromMin, resolvedToMin, allowFullDay);
    const { category, color } = slotCategoryAndColor(slot.name, resolvedFromMin, resolvedToMin);
    const sceneNames = slot.scene_ids.map(id => sceneNameForId(availableScenes, id));
    const slotTitle = label(slot.name);
    const primaryScene = sceneNames[0];
    const displayLabel = primaryScene !== undefined
      && primaryScene.toLowerCase() !== slotTitle.toLowerCase()
      ? `${slotTitle} · ${primaryScene}`
      : slotTitle;
    const usesSolar = isSolarExpression(slot.from) || isSolarExpression(slot.to);

    for (const [startMin, endMin] of parts) {
      result.push({
        slotName: slot.name,
        displayLabel,
        sceneNames,
        rawFrom: slot.from,
        rawTo: slot.to,
        startMin,
        endMin,
        resolvedFromMin,
        resolvedToMin,
        usesSolar,
        category,
        color,
      });
    }
  }

  return result.sort((a, b) => a.startMin - b.startMin);
}

function summarizeRoomMotion(room: Room): { badge: string | null; detail: string | null } {
  if (room.motion_rules.length === 0) return { badge: null, detail: null };
  const luxCaps = room.motion_rules
    .map(r => r.max_illuminance)
    .filter((v): v is number => v != null);
  const minLux = luxCaps.length > 0 ? Math.min(...luxCaps) : null;
  const modes = [...new Set(room.motion_rules.map(r => r.mode))].join(', ');
  if (!room.motion_enabled) {
    return {
      badge: 'Motion Off',
      detail: `Disabled (${modes}${minLux !== null ? ` · ≤${minLux} lx` : ''})`,
    };
  }
  return {
    badge: minLux !== null ? `Motion ≤${minLux}lx` : 'Motion On',
    detail: `Enabled (${modes}${minLux !== null ? ` · max ${minLux} lx` : ''})`,
  };
}

export function buildLightGroupRows(
  rooms: readonly Timed<Room>[],
  solar: SolarTimes,
): LightGroupRow[] {
  const rows: LightGroupRow[] = [];

  for (const { value: room } of rooms) {
    const motionWithSlots = room.motion_rules.find(r => r.schedule.slots.length > 0);
    const hasRoomSlots = room.schedule.slots.length > 0;
    const slots = hasRoomSlots
      ? room.schedule.slots
      : (motionWithSlots?.schedule.slots ?? []);
    const scenes = hasRoomSlots
      ? room.schedule.available_scenes
      : (motionWithSlots?.schedule.available_scenes ?? room.schedule.available_scenes);

    const hasMotion = room.motion_rules.length > 0;
    const hasTimed = room.timed_actions.length > 0;
    if (slots.length === 0 && !hasMotion && !hasTimed) continue;

    const segments = resolveSlotSegments(slots, solar, scenes);
    const pins: LightPin[] = [];
    for (const action of room.timed_actions) {
      const minute = resolveTimeExprMinutes(action.time, solar);
      if (minute === null || minute >= MINUTES_PER_DAY) continue;
      pins.push({
        binding: action.binding,
        minute,
        rawTime: action.time,
        usesSolar: isSolarExpression(action.time),
        actionText: describeAction(action.action),
        overridden: action.overridden,
      });
    }
    pins.sort((a, b) => a.minute - b.minute);

    const motion = summarizeRoomMotion(room);
    rows.push({
      name: room.name,
      displayName: `${label(room.name)} (${room.lights.length})`,
      room: room.room,
      lightCount: room.lights.length,
      activeSlot: room.active_slot,
      motionBadge: motion.badge,
      motionDetail: motion.detail,
      slotsFromMotion: !hasRoomSlots && motionWithSlots !== undefined,
      segments,
      pins,
    });
  }

  return rows;
}

// ==================== SMART PLUGS TIMELINE & KILL-SWITCH ====================

export interface PlugTimedPin {
  minute: number;
  rawTime: string;
  usesSolar: boolean;
  action: PlugAction;
  pillText: string;
  color: string;
}

export interface PlugTimelineRow {
  device: string;
  displayName: string;
  overridden: boolean;
  events: PlugTimedPin[];
}

export type KillSwitchTone = 'ok' | 'warn' | 'blue' | '';

export interface KillSwitchCardEntry {
  key: string;
  device: string;
  plugName: string;
  ruleName: string | null;
  stateLabel: string;
  tone: KillSwitchTone;
  thresholdWatts: number;
  holdoffSecs: number;
  holdoffText: string;
  livePowerWatts: number | null;
  overridden: boolean;
}

export function plugActionColor(action: PlugAction): string {
  switch (action) {
    case 'on': return '#1e7a4b';
    case 'off': return '#c03535';
    case 'toggle': return '#235ea8';
  }
}

export function buildPlugTimelineRows(
  plugs: readonly Timed<Plug>[],
  solar: SolarTimes,
): PlugTimelineRow[] {
  const rows: PlugTimelineRow[] = [];

  for (const { value: plug } of plugs) {
    if (plug.schedule.timed_actions.length === 0) continue;
    const events: PlugTimedPin[] = [];
    for (const item of plug.schedule.timed_actions) {
      const minute = resolveTimeExprMinutes(item.time, solar);
      if (minute === null || minute >= MINUTES_PER_DAY) continue;
      events.push({
        minute,
        rawTime: item.time,
        usesSolar: isSolarExpression(item.time),
        action: item.action,
        pillText: `${formatClockMinutes(minute)} ${item.action.toUpperCase()}`,
        color: plugActionColor(item.action),
      });
    }
    if (events.length === 0) continue;
    events.sort((a, b) => a.minute - b.minute);
    rows.push({
      device: plug.device,
      displayName: plug.display_name ?? label(plug.device),
      overridden: plug.schedule.overridden,
      events,
    });
  }

  return rows;
}

function classifyKillSwitchState(
  state: string,
  idleSinceAgoMs: number | null | undefined,
  holdoffSecs: number,
  receivedAt: number,
  now: number,
): { label: string; tone: KillSwitchTone } {
  const lower = state.toLowerCase();
  const holdoffText = duration(holdoffSecs * 1000);
  if (lower === 'idle') {
    if (idleSinceAgoMs != null) {
      const elapsed = duration(idleSinceAgoMs + Math.max(0, now - receivedAt));
      return { label: `Idle ${elapsed} / ${holdoffText}`, tone: 'warn' };
    }
    return { label: 'Idle', tone: 'warn' };
  }
  if (lower === 'armed') {
    return { label: 'Armed', tone: 'ok' };
  }
  if (lower === 'suppressed') {
    return { label: 'Suppressed', tone: 'warn' };
  }
  if (lower === 'triggered' || lower === 'tripped') {
    return { label: 'Triggered · Off', tone: 'blue' };
  }
  return { label: label(state), tone: '' };
}

export function buildKillSwitchCards(
  plugs: readonly Timed<Plug>[],
  now: number,
): KillSwitchCardEntry[] {
  const cards: KillSwitchCardEntry[] = [];

  for (const { value: plug, receivedAt } of plugs) {
    const plugName = plug.display_name ?? label(plug.device);
    if (plug.kill_switch_rules.length > 0) {
      const multi = plug.kill_switch_rules.length > 1;
      for (const rule of plug.kill_switch_rules) {
        const status = classifyKillSwitchState(
          rule.state,
          rule.idle_since_ago_ms,
          rule.holdoff_secs,
          receivedAt,
          now,
        );
        cards.push({
          key: `${plug.device}:${rule.rule_name}`,
          device: plug.device,
          plugName,
          ruleName: multi ? label(rule.rule_name) : null,
          stateLabel: status.label,
          tone: status.tone,
          thresholdWatts: rule.threshold_watts,
          holdoffSecs: rule.holdoff_secs,
          holdoffText: duration(rule.holdoff_secs * 1000),
          livePowerWatts: plug.power_watts ?? plug.actual_value?.power ?? null,
          overridden: rule.overridden || plug.schedule.overridden,
        });
      }
    } else if (plug.schedule.kill_switch != null) {
      const ks = plug.schedule.kill_switch;
      const inferredState = plug.idle_since_ago_ms != null
        ? 'idle'
        : plug.actual_value?.on === true
          ? 'armed'
          : 'inactive';
      const status = classifyKillSwitchState(
        inferredState,
        plug.idle_since_ago_ms,
        ks.holdoff_secs,
        receivedAt,
        now,
      );
      cards.push({
        key: `${plug.device}:schedule`,
        device: plug.device,
        plugName,
        ruleName: null,
        stateLabel: status.label,
        tone: status.tone,
        thresholdWatts: ks.threshold_watts,
        holdoffSecs: ks.holdoff_secs,
        holdoffText: duration(ks.holdoff_secs * 1000),
        livePowerWatts: plug.power_watts ?? plug.actual_value?.power ?? null,
        overridden: plug.schedule.overridden,
      });
    }
  }

  return cards;
}
