import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { label } from './format';
import type { Valve } from './protocol';
import {
  DAY_FULL_LABELS,
  DAY_SHORT_LABELS,
  SCHEDULE_DAYS,
  approxSolarTimes,
  buildKillSwitchCards,
  buildLightGroupRows,
  buildPlugTimelineRows,
  currentMinuteOfDay,
  formatClockMinutes,
  heatingTempAtMinute,
  heatingTempColor,
  valveDaySegments,
  valveLiveTemp,
  weekdayFromDate,
  type HeatingSegment,
  type LightGroupRow,
  type LightPin,
  type LightSlotSegment,
  type PlugTimedPin,
  type PlugTimelineRow,
  type ScheduleDay,
} from './scheduleViz';
import type { DashboardState } from './store';
import { MINUTES_PER_DAY } from './timeExpression';

type DaySelection = 'today' | ScheduleDay;

interface TooltipState {
  x: number;
  y: number;
  content: React.ReactNode;
}

const SVG_W = 1160;
const ZONE_COLORS = ['var(--amber)', 'var(--blue)', 'var(--accent)', 'var(--purple)'] as const;

function truncateLabel(text: string, maxChars: number): string {
  if (maxChars <= 3) return text.slice(0, Math.max(1, maxChars));
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`;
}

function FloatingTooltip({ tooltip }: { tooltip: TooltipState | null }) {
  if (tooltip === null) return null;
  const maxLeft = typeof window === 'undefined' ? tooltip.x : window.innerWidth - 280;
  const maxTop = typeof window === 'undefined' ? tooltip.y : window.innerHeight - 280;
  return createPortal(
    <div
      role="tooltip"
      className="chart-tooltip sched-tooltip"
      style={{
        left: Math.max(8, Math.min(tooltip.x + 14, maxLeft)),
        top: Math.max(8, Math.min(tooltip.y + 14, maxTop)),
      }}
    >
      {tooltip.content}
    </div>,
    document.body,
  );
}

interface PositionedValve {
  zoneName: string;
  valve: Valve;
  displayName: string;
  liveTemp: number | null;
  segments: HeatingSegment[];
  y: number;
}

interface PositionedZone {
  name: string;
  displayName: string;
  valveCount: number;
  headerY: number;
  color: string;
}

export function SchedulesView({
  state,
  onJump,
}: {
  state: DashboardState;
  onJump: (page: 'heating' | 'lights' | 'plugs', query: string) => void;
}) {
  const [nowDate, setNowDate] = useState<Date>(() => new Date());
  const [daySelection, setDaySelection] = useState<DaySelection>('today');
  const [heatHover, setHeatHover] = useState<{ minute: number; clientX: number; clientY: number } | null>(null);
  const [floatingTip, setFloatingTip] = useState<TooltipState | null>(null);
  const heatSvgRef = useRef<SVGSVGElement>(null);

  useEffect(() => {
    const timer = window.setInterval(() => setNowDate(new Date()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  const todayWeekday = weekdayFromDate(nowDate);
  const activeDay: ScheduleDay = daySelection === 'today' ? todayWeekday : daySelection;
  const nowMin = currentMinuteOfDay(nowDate);
  const nowMs = nowDate.getTime();
  const solar = useMemo(() => approxSolarTimes(nowDate), [
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate(),
  ]);

  // ==================== 1. HEATING MATRIX DATA ====================
  const heatLayout = useMemo(() => {
    const pL = 248;
    const pR = 18;
    const pT = 28;
    const pB = 28;
    const rowH = 34;
    const zoneHeadH = 22;
    const zoneGap = 10;
    const plotW = SVG_W - pL - pR;

    const zones: PositionedZone[] = [];
    const valves: PositionedValve[] = [];
    let cursorY = pT;

    state.heating.forEach((zoneEntry, zIdx) => {
      const zone = zoneEntry.value;
      if (zone.trvs.length === 0) return;
      zones.push({
        name: zone.name,
        displayName: label(zone.name),
        valveCount: zone.trvs.length,
        headerY: cursorY + 15,
        color: ZONE_COLORS[zIdx % ZONE_COLORS.length]!,
      });
      cursorY += zoneHeadH;

      for (const valve of zone.trvs) {
        valves.push({
          zoneName: zone.name,
          valve,
          displayName: label(valve.device),
          liveTemp: valveLiveTemp(valve),
          segments: valveDaySegments(valve, activeDay),
          y: cursorY,
        });
        cursorY += rowH;
      }
      cursorY += zoneGap;
    });

    const totalH = Math.max(120, cursorY - (zones.length > 0 ? zoneGap : 0) + pB);
    const xOf = (min: number) => pL + (min / MINUTES_PER_DAY) * plotW;
    return { pL, pR, pT, pB, rowH, plotW, totalH, zones, valves, xOf };
  }, [state.heating, activeDay]);

  const handleHeatMouseMove = (event: React.MouseEvent<SVGSVGElement>) => {
    const svg = heatSvgRef.current;
    if (svg === null || heatLayout.valves.length === 0) return;
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const svgX = ((event.clientX - rect.left) / rect.width) * SVG_W;
    const svgY = ((event.clientY - rect.top) / rect.height) * heatLayout.totalH;
    if (
      svgX < heatLayout.pL
      || svgX > SVG_W - heatLayout.pR
      || svgY < heatLayout.pT
      || svgY > heatLayout.totalH - heatLayout.pB
    ) {
      setHeatHover(null);
      return;
    }
    const rawMin = ((svgX - heatLayout.pL) / heatLayout.plotW) * MINUTES_PER_DAY;
    const minute = Math.max(0, Math.min(MINUTES_PER_DAY - 1, Math.floor(rawMin)));
    setHeatHover({ minute, clientX: event.clientX, clientY: event.clientY });
  };

  const heatTooltip: TooltipState | null = useMemo(() => {
    if (heatHover === null || heatLayout.valves.length === 0) return null;
    const dayTitle = daySelection === 'today'
      ? `TODAY · ${DAY_FULL_LABELS[activeDay].toUpperCase()}`
      : DAY_FULL_LABELS[activeDay].toUpperCase();
    return {
      x: heatHover.clientX,
      y: heatHover.clientY,
      content: (
        <>
          <strong className="sched-tip-head">
            {formatClockMinutes(heatHover.minute)} · {dayTitle}
          </strong>
          <dl>
            {heatLayout.valves.map(item => {
              const seg = heatingTempAtMinute(item.segments, heatHover.minute);
              const color = seg !== null ? heatingTempColor(seg.temperature) : 'var(--muted)';
              const suffix = item.valve.boost !== null
                ? ` · Boost ${item.valve.boost.temperature.toFixed(1)}°`
                : seg?.fallback
                  ? ' · setpoint'
                  : '';
              return (
                <div className="sched-tip-row" key={item.valve.device}>
                  <dt>
                    <span className="sched-tip-dot" style={{ background: color }} />
                    {item.displayName}
                  </dt>
                  <dd>
                    {seg !== null ? `${seg.temperature.toFixed(1)}°C` : '—'}
                    {suffix !== '' && <span className="sched-tip-note">{suffix}</span>}
                  </dd>
                </div>
              );
            })}
          </dl>
        </>
      ),
    };
  }, [heatHover, heatLayout.valves, daySelection, activeDay]);

  // ==================== 2. LIGHTING DAY-CYCLE DATA ====================
  const lightRows = useMemo(
    () => buildLightGroupRows(state.rooms, solar),
    [state.rooms, solar],
  );

  const lightLayout = useMemo(() => {
    const pL = 248;
    const pR = 18;
    const pT = 40;
    const pB = 28;
    const rowH = 38;
    const plotW = SVG_W - pL - pR;
    const totalH = Math.max(120, pT + lightRows.length * rowH + pB);
    const xOf = (min: number) => pL + (min / MINUTES_PER_DAY) * plotW;
    return { pL, pR, pT, pB, rowH, plotW, totalH, xOf };
  }, [lightRows.length]);

  const showLightSlotTooltip = (
    event: React.MouseEvent,
    row: LightGroupRow,
    seg: LightSlotSegment,
  ) => {
    const resolvedRange = `${formatClockMinutes(seg.resolvedFromMin)}–${formatClockMinutes(seg.resolvedToMin)}`;
    const rawRange = `${seg.rawFrom} → ${seg.rawTo}`;
    setFloatingTip({
      x: event.clientX,
      y: event.clientY,
      content: (
        <>
          <strong className="sched-tip-head">
            {label(row.name)} · {label(seg.slotName)}
          </strong>
          <dl>
            <dt>Window</dt>
            <dd>{seg.usesSolar ? `≈ ${resolvedRange}` : resolvedRange}</dd>
            <dt>Expression</dt>
            <dd className="mono">{rawRange}</dd>
            {seg.sceneNames.length > 0 && (
              <>
                <dt>{seg.sceneNames.length === 1 ? 'Scene' : 'Scenes'}</dt>
                <dd>{seg.sceneNames.join(', ')}</dd>
              </>
            )}
            {row.activeSlot !== null && (
              <>
                <dt>Active slot</dt>
                <dd>{label(row.activeSlot)}</dd>
              </>
            )}
            {row.motionDetail !== null && (
              <>
                <dt>Motion</dt>
                <dd>{row.motionDetail}</dd>
              </>
            )}
            {row.slotsFromMotion && (
              <>
                <dt>Source</dt>
                <dd>Motion rule schedule</dd>
              </>
            )}
          </dl>
        </>
      ),
    });
  };

  const showLightPinTooltip = (
    event: React.MouseEvent,
    row: LightGroupRow,
    pin: LightPin,
  ) => {
    setFloatingTip({
      x: event.clientX,
      y: event.clientY,
      content: (
        <>
          <strong className="sched-tip-head">
            {label(row.name)} · Timed Action
          </strong>
          <dl>
            <dt>Binding</dt>
            <dd>{label(pin.binding)}</dd>
            <dt>Action</dt>
            <dd>{pin.actionText}</dd>
            <dt>Time</dt>
            <dd>
              {pin.usesSolar ? `≈ ${formatClockMinutes(pin.minute)} (${pin.rawTime})` : pin.rawTime}
            </dd>
            {pin.overridden && (
              <>
                <dt>Override</dt>
                <dd>Active</dd>
              </>
            )}
          </dl>
        </>
      ),
    });
  };

  // ==================== 3. SMART PLUGS DATA ====================
  const plugTimelineRows = useMemo(
    () => buildPlugTimelineRows(state.plugs, solar),
    [state.plugs, solar],
  );

  const killSwitchCards = useMemo(
    () => buildKillSwitchCards(state.plugs, nowMs),
    [state.plugs, nowMs],
  );

  const plugLayout = useMemo(() => {
    const pL = 220;
    const pR = 18;
    const pT = 26;
    const pB = 28;
    const rowH = 38;
    const plotW = SVG_W - pL - pR;
    const totalH = Math.max(100, pT + plugTimelineRows.length * rowH + pB);
    const xOf = (min: number) => pL + (min / MINUTES_PER_DAY) * plotW;
    return { pL, pR, pT, pB, rowH, plotW, totalH, xOf };
  }, [plugTimelineRows.length]);

  const showPlugPinTooltip = (
    event: React.MouseEvent,
    row: PlugTimelineRow,
    pin: PlugTimedPin,
  ) => {
    setFloatingTip({
      x: event.clientX,
      y: event.clientY,
      content: (
        <>
          <strong className="sched-tip-head">{row.displayName}</strong>
          <dl>
            <dt>Action</dt>
            <dd>{pin.action.toUpperCase()}</dd>
            <dt>Time</dt>
            <dd>
              {pin.usesSolar ? `≈ ${formatClockMinutes(pin.minute)} (${pin.rawTime})` : pin.rawTime}
            </dd>
            {row.overridden && (
              <>
                <dt>Schedule</dt>
                <dd>Override active</dd>
              </>
            )}
          </dl>
        </>
      ),
    });
  };

  const zoneSummary = heatLayout.zones.map(z => z.displayName).join(' + ');
  const activeTooltip = heatTooltip ?? floatingTip;

  return (
    <div className="schedules-view">
      {/* ==================== 1. WHOLE-HOUSE HEATING MATRIX ==================== */}
      <section className="card" aria-label="Whole-House Heating Schedule Matrix">
        <div className="card-head">
          <div>
            <div className="card-title">
              1. Whole-House Heating Schedule Matrix ({heatLayout.valves.length}{' '}
              {heatLayout.valves.length === 1 ? 'Radiator Valve' : 'Radiator Valves'})
              {zoneSummary !== '' && <span className="pill blue">{zoneSummary}</span>}
            </div>
            <div className="card-sub">
              Compare every room&apos;s scheduled target temperature across 24 hours · Hover to inspect all rooms at any minute · Click a row to open Heating
            </div>
          </div>
          <div className="sched-day-seg" role="group" aria-label="Schedule day of week">
            <button
              type="button"
              aria-pressed={daySelection === 'today'}
              onClick={() => setDaySelection('today')}
            >
              Today ({DAY_SHORT_LABELS[todayWeekday]})
            </button>
            {SCHEDULE_DAYS.map(day => (
              <button
                key={day}
                type="button"
                aria-pressed={daySelection === day}
                aria-label={DAY_FULL_LABELS[day]}
                onClick={() => setDaySelection(day)}
              >
                {DAY_SHORT_LABELS[day]}
              </button>
            ))}
          </div>
        </div>

        <div className="card-body">
          {heatLayout.valves.length === 0 ? (
            <p className="muted-empty">No radiator valves configured.</p>
          ) : (
            <div className="chart-wrap">
              <svg
                ref={heatSvgRef}
                className="sched-svg"
                viewBox={`0 0 ${SVG_W} ${heatLayout.totalH}`}
                role="img"
                aria-label={`Whole-house heating schedule matrix for ${DAY_FULL_LABELS[activeDay]}`}
                onMouseMove={handleHeatMouseMove}
                onMouseLeave={() => setHeatHover(null)}
              >
                {/* 2-hour grid lines & x-axis labels */}
                {Array.from({ length: 13 }, (_, i) => i * 2).map(hour => {
                  const x = heatLayout.xOf(hour * 60);
                  return (
                    <g key={hour}>
                      <line
                        x1={x}
                        y1={heatLayout.pT}
                        x2={x}
                        y2={heatLayout.totalH - heatLayout.pB}
                        stroke="var(--border)"
                        strokeWidth="0.9"
                      />
                      <text
                        x={x}
                        y={heatLayout.totalH - 9}
                        textAnchor="middle"
                        fontSize="10"
                        fill="var(--muted)"
                      >
                        {String(hour % 24).padStart(2, '0')}:00
                      </text>
                    </g>
                  );
                })}

                {/* Zone headers */}
                {heatLayout.zones.map(zone => (
                  <text
                    key={zone.name}
                    x="10"
                    y={zone.headerY}
                    fontSize="10.5"
                    fontWeight="800"
                    fill={zone.color}
                  >
                    {zone.displayName.toUpperCase()} ({zone.valveCount}{' '}
                    {zone.valveCount === 1 ? 'VALVE' : 'VALVES'})
                  </text>
                ))}

                {/* Valve rows */}
                {heatLayout.valves.map(item => {
                  const { valve, y } = item;
                  const cy = y + heatLayout.rowH / 2;
                  const hasBoost = valve.boost !== null;
                  const hasOverride = valve.schedule_override;

                  // Right-to-left badge layout before live temperature at x = pL - 8
                  let badgeRight = heatLayout.pL - 52;
                  const boostText = hasBoost ? `🔥 ${valve.boost!.temperature.toFixed(0)}°` : '';
                  const boostW = hasBoost ? 46 : 0;
                  const boostX = badgeRight - boostW;
                  if (hasBoost) badgeRight = boostX - 4;

                  const ovrW = hasOverride ? 32 : 0;
                  const ovrX = badgeRight - ovrW;
                  if (hasOverride) badgeRight = ovrX - 4;

                  const maxNameChars = Math.max(8, Math.floor((badgeRight - 14) / 6.8));

                  return (
                    <g
                      key={valve.device}
                      className="sched-row"
                      role="button"
                      tabIndex={0}
                      aria-label={`Open ${item.displayName} in Heating`}
                      onClick={() => onJump('heating', item.displayName)}
                      onKeyDown={event => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          onJump('heating', item.displayName);
                        }
                      }}
                    >
                      <title>
                        {item.displayName}
                        {item.liveTemp !== null ? ` · Live ${item.liveTemp.toFixed(1)}°C` : ''}
                        {hasOverride ? ' · Override active' : ''}
                        {hasBoost ? ` · Boost ${valve.boost!.temperature.toFixed(1)}°C` : ''}
                      </title>
                      <rect
                        className="sched-row-bg"
                        x="2"
                        y={y}
                        width={SVG_W - 4}
                        height={heatLayout.rowH}
                        rx="6"
                      />
                      <text x="10" y={cy + 4} fontSize="11.5" fontWeight="700" fill="var(--ink)">
                        {truncateLabel(item.displayName, maxNameChars)}
                      </text>

                      {hasOverride && (
                        <g>
                          <rect
                            x={ovrX}
                            y={cy - 8}
                            width={ovrW}
                            height="16"
                            rx="8"
                            fill="var(--blue-soft)"
                            stroke="var(--blue)"
                            strokeWidth="0.7"
                          />
                          <text
                            x={ovrX + ovrW / 2}
                            y={cy + 3}
                            textAnchor="middle"
                            fontSize="8.5"
                            fontWeight="800"
                            fill="var(--blue)"
                          >
                            OVR
                          </text>
                        </g>
                      )}

                      {hasBoost && (
                        <g>
                          <rect
                            x={boostX}
                            y={cy - 8}
                            width={boostW}
                            height="16"
                            rx="8"
                            fill="var(--amber-soft)"
                            stroke="var(--amber)"
                            strokeWidth="0.7"
                          />
                          <text
                            x={boostX + boostW / 2}
                            y={cy + 3}
                            textAnchor="middle"
                            fontSize="8.5"
                            fontWeight="800"
                            fill="var(--amber)"
                          >
                            {boostText}
                          </text>
                        </g>
                      )}

                      <text
                        x={heatLayout.pL - 8}
                        y={cy + 4}
                        textAnchor="end"
                        fontSize="10.5"
                        fontWeight="700"
                        fill="var(--accent)"
                      >
                        {item.liveTemp === null ? '—' : `${item.liveTemp.toFixed(1)}°`}
                      </text>

                      {item.segments.length === 0 ? (
                        <g>
                          <rect
                            x={heatLayout.pL + 1}
                            y={y + 4}
                            width={heatLayout.plotW - 2}
                            height={heatLayout.rowH - 8}
                            rx="5"
                            fill="var(--surface-3)"
                            stroke="var(--border-strong)"
                            strokeDasharray="4 3"
                          />
                          <text
                            x={heatLayout.pL + heatLayout.plotW / 2}
                            y={cy + 4}
                            textAnchor="middle"
                            fontSize="10"
                            fontWeight="650"
                            fill="var(--muted)"
                          >
                            No schedule
                          </text>
                        </g>
                      ) : (
                        item.segments.map((seg, sIdx) => {
                          const x = heatLayout.xOf(seg.startMin) + 1;
                          const w = Math.max(2, heatLayout.xOf(seg.endMin) - heatLayout.xOf(seg.startMin) - 2);
                          const tempText = seg.fallback
                            ? `${seg.temperature}° (setpoint)`
                            : `${seg.temperature}°`;
                          return (
                            <g key={`${seg.startMin}-${seg.endMin}-${sIdx}`}>
                              <rect
                                x={x}
                                y={y + 4}
                                width={w}
                                height={heatLayout.rowH - 8}
                                rx="5"
                                fill={heatingTempColor(seg.temperature)}
                                opacity={seg.fallback ? 0.62 : 0.9}
                                stroke={seg.fallback ? 'var(--ink)' : 'none'}
                                strokeOpacity={seg.fallback ? 0.28 : 0}
                                strokeDasharray={seg.fallback ? '4 3' : undefined}
                              />
                              {w > (seg.fallback ? 90 : 34) && (
                                <text
                                  x={x + w / 2}
                                  y={cy + 4}
                                  textAnchor="middle"
                                  fontSize="10.5"
                                  fontWeight="750"
                                  fill="#fff"
                                  pointerEvents="none"
                                >
                                  {tempText}
                                </text>
                              )}
                            </g>
                          );
                        })
                      )}
                    </g>
                  );
                })}

                {/* NOW hairline */}
                <g pointerEvents="none">
                  <line
                    x1={heatLayout.xOf(nowMin)}
                    y1={heatLayout.pT - 6}
                    x2={heatLayout.xOf(nowMin)}
                    y2={heatLayout.totalH - heatLayout.pB}
                    stroke="var(--bad)"
                    strokeWidth="1.6"
                    strokeDasharray="4 3"
                  />
                  <rect
                    x={Math.max(heatLayout.pL - 18, Math.min(SVG_W - heatLayout.pR - 36, heatLayout.xOf(nowMin) - 18))}
                    y={heatLayout.pT - 20}
                    width="36"
                    height="14"
                    rx="4"
                    fill="var(--bad)"
                  />
                  <text
                    x={Math.max(heatLayout.pL, Math.min(SVG_W - heatLayout.pR - 18, heatLayout.xOf(nowMin)))}
                    y={heatLayout.pT - 10}
                    textAnchor="middle"
                    fontSize="9"
                    fontWeight="800"
                    fill="#fff"
                  >
                    NOW
                  </text>
                </g>

                {/* Interactive hover hairline */}
                {heatHover !== null && (
                  <line
                    x1={heatLayout.xOf(heatHover.minute)}
                    y1={heatLayout.pT}
                    x2={heatLayout.xOf(heatHover.minute)}
                    y2={heatLayout.totalH - heatLayout.pB}
                    stroke="var(--ink)"
                    strokeWidth="1.2"
                    opacity="0.55"
                    pointerEvents="none"
                  />
                )}
              </svg>
            </div>
          )}

          <div className="sched-legend">
            <span className="leg-i">
              <span className="leg-box" style={{ background: '#3b6fa0' }} />
              ≤16.5°C (Eco / Cold)
            </span>
            <span className="leg-i">
              <span className="leg-box" style={{ background: '#2b8a78' }} />
              17–18.5°C (Night / Setback)
            </span>
            <span className="leg-i">
              <span className="leg-box" style={{ background: '#d48a1f' }} />
              19–20.5°C (Comfort Day)
            </span>
            <span className="leg-i">
              <span className="leg-box" style={{ background: '#c94c2e' }} />
              &gt;20.5°C (Warm / Boost)
            </span>
            <span className="leg-i sched-legend-right">
              <span className="pill blue">OVR</span> Manual override
              <span className="pill warn">🔥</span> Active boost
            </span>
          </div>
        </div>
      </section>

      {/* ==================== 2. LIGHTING DAY-CYCLE TIMELINE ==================== */}
      <section className="card" aria-label="Lighting Day-Cycle Slots, Motion Windows and Timed Actions">
        <div className="card-head">
          <div>
            <div className="card-title">
              2. Lighting Day-Cycle Slots, Motion Windows &amp; Timed Actions
              <span
                className="pill warn"
                title="Approximate seasonal local solar markers used to plot sunrise/sunset-relative expressions"
              >
                ☀ ~Sunrise {formatClockMinutes(solar.sunriseMin)} · ☾ ~Sunset {formatClockMinutes(solar.sunsetMin)} (approx.)
              </span>
            </div>
            <div className="card-sub">
              Visualizes daily lighting slots, sunrise/sunset-relative windows, active scenes, motion lux ceilings, and timed-action pins · Hover for raw expressions
            </div>
          </div>
          <span className="pill">Click any row to open Lights</span>
        </div>

        <div className="card-body">
          {lightRows.length === 0 ? (
            <p className="muted-empty">No light groups have schedule slots, motion rules, or timed actions.</p>
          ) : (
            <div className="chart-wrap">
              <svg
                className="sched-svg"
                viewBox={`0 0 ${SVG_W} ${lightLayout.totalH}`}
                role="img"
                aria-label="Lighting day-cycle slots, motion windows and timed actions"
                onMouseLeave={() => setFloatingTip(null)}
              >
                {/* 2-hour grid lines */}
                {Array.from({ length: 13 }, (_, i) => i * 2).map(hour => {
                  const x = lightLayout.xOf(hour * 60);
                  return (
                    <g key={hour}>
                      <line
                        x1={x}
                        y1={lightLayout.pT}
                        x2={x}
                        y2={lightLayout.totalH - lightLayout.pB}
                        stroke="var(--border)"
                        strokeWidth="0.8"
                      />
                      <text
                        x={x}
                        y={lightLayout.totalH - 9}
                        textAnchor="middle"
                        fontSize="10"
                        fill="var(--muted)"
                      >
                        {String(hour % 24).padStart(2, '0')}:00
                      </text>
                    </g>
                  );
                })}

                {/* Approximate sunrise & sunset vertical markers */}
                {[
                  { min: solar.sunriseMin, text: `☀ ~Sunrise ${formatClockMinutes(solar.sunriseMin)}` },
                  { min: solar.sunsetMin, text: `☾ ~Sunset ${formatClockMinutes(solar.sunsetMin)}` },
                ].map(marker => {
                  const mx = lightLayout.xOf(marker.min);
                  return (
                    <g key={marker.text} pointerEvents="none">
                      <line
                        x1={mx}
                        y1={lightLayout.pT - 14}
                        x2={mx}
                        y2={lightLayout.totalH - lightLayout.pB}
                        stroke="var(--amber)"
                        strokeWidth="1.3"
                        strokeDasharray="4 3"
                      />
                      <text
                        x={Math.max(lightLayout.pL + 50, Math.min(SVG_W - lightLayout.pR - 50, mx))}
                        y={13}
                        textAnchor="middle"
                        fontSize="10"
                        fontWeight="750"
                        fill="var(--amber)"
                      >
                        {marker.text}
                      </text>
                    </g>
                  );
                })}

                {/* Light group rows */}
                {lightRows.map((row, rIdx) => {
                  const y = lightLayout.pT + rIdx * lightLayout.rowH;
                  const cy = y + lightLayout.rowH / 2;
                  const maxChars = row.motionBadge !== null ? 21 : 33;

                  return (
                    <g
                      key={row.name}
                      className="sched-row"
                      role="button"
                      tabIndex={0}
                      aria-label={`Open ${label(row.name)} in Lights`}
                      onClick={() => onJump('lights', label(row.name))}
                      onKeyDown={event => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          onJump('lights', label(row.name));
                        }
                      }}
                    >
                      <rect
                        className="sched-row-bg"
                        x="2"
                        y={y}
                        width={SVG_W - 4}
                        height={lightLayout.rowH}
                        rx="6"
                      />
                      <text x="10" y={cy + 4} fontSize="11.5" fontWeight="700" fill="var(--ink)">
                        {truncateLabel(row.displayName, maxChars)}
                      </text>

                      {row.motionBadge !== null && (
                        <text
                          x={lightLayout.pL - 8}
                          y={cy + 3.5}
                          textAnchor="end"
                          fontSize="9.5"
                          fontWeight="750"
                          fill={row.motionBadge === 'Motion Off' ? 'var(--muted)' : 'var(--accent)'}
                        >
                          {row.motionBadge}
                        </text>
                      )}

                      {row.segments.length === 0 ? (
                        <line
                          x1={lightLayout.pL}
                          y1={cy}
                          x2={SVG_W - lightLayout.pR}
                          y2={cy}
                          stroke="var(--border-strong)"
                          strokeWidth="1.5"
                          strokeDasharray="3 3"
                        />
                      ) : (
                        row.segments.map((seg, sIdx) => {
                          const x = lightLayout.xOf(seg.startMin) + 1;
                          const w = Math.max(2, lightLayout.xOf(seg.endMin) - lightLayout.xOf(seg.startMin) - 2);
                          const labelChars = Math.floor((w - 10) / 6.3);
                          return (
                            <g
                              key={`${seg.slotName}-${seg.startMin}-${sIdx}`}
                              onMouseMove={event => showLightSlotTooltip(event, row, seg)}
                              onMouseLeave={() => setFloatingTip(null)}
                            >
                              <rect
                                x={x}
                                y={y + 6}
                                width={w}
                                height={lightLayout.rowH - 12}
                                rx="5"
                                fill={seg.color}
                                opacity="0.88"
                              />
                              {w > 54 && (
                                <text
                                  x={x + w / 2}
                                  y={cy + 4}
                                  textAnchor="middle"
                                  fontSize="10"
                                  fontWeight="700"
                                  fill="#fff"
                                  pointerEvents="none"
                                >
                                  {truncateLabel(seg.displayLabel, labelChars)}
                                </text>
                              )}
                            </g>
                          );
                        })
                      )}

                      {/* Timed action pins */}
                      {row.pins.map((pin, pIdx) => {
                        const px = lightLayout.xOf(pin.minute);
                        return (
                          <g
                            key={`${pin.binding}-${pIdx}`}
                            onMouseMove={event => {
                              event.stopPropagation();
                              showLightPinTooltip(event, row, pin);
                            }}
                            onMouseLeave={() => setFloatingTip(null)}
                          >
                            <circle
                              cx={px}
                              cy={cy}
                              r="6"
                              fill="var(--bad)"
                              stroke="var(--surface)"
                              strokeWidth="1.6"
                            />
                          </g>
                        );
                      })}
                    </g>
                  );
                })}

                {/* NOW hairline */}
                <g pointerEvents="none">
                  <line
                    x1={lightLayout.xOf(nowMin)}
                    y1={lightLayout.pT - 6}
                    x2={lightLayout.xOf(nowMin)}
                    y2={lightLayout.totalH - lightLayout.pB}
                    stroke="var(--bad)"
                    strokeWidth="1.5"
                    strokeDasharray="4 3"
                  />
                  <rect
                    x={Math.max(lightLayout.pL - 18, Math.min(SVG_W - lightLayout.pR - 36, lightLayout.xOf(nowMin) - 18))}
                    y={lightLayout.pT - 19}
                    width="36"
                    height="13"
                    rx="4"
                    fill="var(--bad)"
                  />
                  <text
                    x={Math.max(lightLayout.pL, Math.min(SVG_W - lightLayout.pR - 18, lightLayout.xOf(nowMin)))}
                    y={lightLayout.pT - 9.5}
                    textAnchor="middle"
                    fontSize="8.5"
                    fontWeight="800"
                    fill="#fff"
                  >
                    NOW
                  </text>
                </g>
              </svg>
            </div>
          )}

          <div className="sched-legend">
            <span className="leg-i">
              <span className="leg-box" style={{ background: '#334155' }} />
              Night slot
            </span>
            <span className="leg-i">
              <span className="leg-box" style={{ background: '#d97706' }} />
              Morning slot
            </span>
            <span className="leg-i">
              <span className="leg-box" style={{ background: '#1e7a4b' }} />
              Day slot
            </span>
            <span className="leg-i">
              <span className="leg-box" style={{ background: '#6d4aff' }} />
              Evening slot
            </span>
            <span className="leg-i">
              <span className="leg-box leg-pin" />
              Timed Action (hover for details)
            </span>
          </div>
        </div>
      </section>

      {/* ==================== 3. SMART PLUGS TIMELINE & KILL-SWITCH ==================== */}
      <section className="card" aria-label="Smart Plugs Timed Schedules and Idle Kill-Switch Rules">
        <div className="card-head">
          <div>
            <div className="card-title">
              3. Smart Plugs — Daily Timed Schedules &amp; Idle Kill-Switch Rules
            </div>
            <div className="card-sub">
              All plug timed on/off/toggle schedules &amp; auto-off power thresholds in one overview · Click any row or card to open Plugs
            </div>
          </div>
          <span className={`pill ${killSwitchCards.length > 0 || plugTimelineRows.length > 0 ? 'ok' : ''}`}>
            {killSwitchCards.length} kill-switch {killSwitchCards.length === 1 ? 'rule' : 'rules'} ·{' '}
            {plugTimelineRows.length} timed {plugTimelineRows.length === 1 ? 'schedule' : 'schedules'}
          </span>
        </div>

        <div className="card-body">
          {plugTimelineRows.length === 0 ? (
            <p className="muted-empty">No smart plugs have daily timed actions configured.</p>
          ) : (
            <div className="chart-wrap">
              <svg
                className="sched-svg"
                viewBox={`0 0 ${SVG_W} ${plugLayout.totalH}`}
                role="img"
                aria-label="Smart plug timed actions 24 hour timeline"
                onMouseLeave={() => setFloatingTip(null)}
              >
                {/* 3-hour grid lines */}
                {Array.from({ length: 9 }, (_, i) => i * 3).map(hour => {
                  const x = plugLayout.xOf(hour * 60);
                  return (
                    <g key={hour}>
                      <line
                        x1={x}
                        y1={plugLayout.pT}
                        x2={x}
                        y2={plugLayout.totalH - plugLayout.pB}
                        stroke="var(--border)"
                        strokeWidth="0.8"
                      />
                      <text
                        x={x}
                        y={plugLayout.totalH - 9}
                        textAnchor="middle"
                        fontSize="10"
                        fill="var(--muted)"
                      >
                        {String(hour % 24).padStart(2, '0')}:00
                      </text>
                    </g>
                  );
                })}

                {/* Plug rows */}
                {plugTimelineRows.map((row, rIdx) => {
                  const y = plugLayout.pT + rIdx * plugLayout.rowH;
                  const cy = y + plugLayout.rowH / 2;
                  return (
                    <g
                      key={row.device}
                      className="sched-row"
                      role="button"
                      tabIndex={0}
                      aria-label={`Open ${row.displayName} in Plugs`}
                      onClick={() => onJump('plugs', row.displayName)}
                      onKeyDown={event => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          onJump('plugs', row.displayName);
                        }
                      }}
                    >
                      <rect
                        className="sched-row-bg"
                        x="2"
                        y={y}
                        width={SVG_W - 4}
                        height={plugLayout.rowH}
                        rx="6"
                      />
                      <line
                        x1={plugLayout.pL}
                        y1={cy}
                        x2={SVG_W - plugLayout.pR}
                        y2={cy}
                        stroke="var(--border-strong)"
                        strokeWidth="1.5"
                      />
                      <text x="10" y={cy + 4} fontSize="11.5" fontWeight="700" fill="var(--ink)">
                        {truncateLabel(row.displayName, 28)}
                      </text>

                      {row.events.map((ev, eIdx) => {
                        const rawCx = plugLayout.xOf(ev.minute);
                        const pillW = Math.max(58, Math.round(ev.pillText.length * 6.2 + 14));
                        const pillX = Math.max(
                          plugLayout.pL + 2,
                          Math.min(SVG_W - plugLayout.pR - pillW - 2, rawCx - pillW / 2),
                        );
                        return (
                          <g
                            key={`${ev.minute}-${ev.action}-${eIdx}`}
                            onMouseMove={event => {
                              event.stopPropagation();
                              showPlugPinTooltip(event, row, ev);
                            }}
                            onMouseLeave={() => setFloatingTip(null)}
                          >
                            <rect
                              x={pillX}
                              y={cy - 10}
                              width={pillW}
                              height="20"
                              rx="10"
                              fill={ev.color}
                            />
                            <text
                              x={pillX + pillW / 2}
                              y={cy + 3.5}
                              textAnchor="middle"
                              fontSize="9.5"
                              fontWeight="800"
                              fill="#fff"
                              pointerEvents="none"
                            >
                              {ev.pillText}
                            </text>
                          </g>
                        );
                      })}
                    </g>
                  );
                })}

                {/* NOW hairline */}
                <g pointerEvents="none">
                  <line
                    x1={plugLayout.xOf(nowMin)}
                    y1={plugLayout.pT - 6}
                    x2={plugLayout.xOf(nowMin)}
                    y2={plugLayout.totalH - plugLayout.pB}
                    stroke="var(--bad)"
                    strokeWidth="1.5"
                    strokeDasharray="4 3"
                  />
                  <rect
                    x={Math.max(plugLayout.pL - 18, Math.min(SVG_W - plugLayout.pR - 36, plugLayout.xOf(nowMin) - 18))}
                    y={plugLayout.pT - 19}
                    width="36"
                    height="13"
                    rx="4"
                    fill="var(--bad)"
                  />
                  <text
                    x={Math.max(plugLayout.pL, Math.min(SVG_W - plugLayout.pR - 18, plugLayout.xOf(nowMin)))}
                    y={plugLayout.pT - 9.5}
                    textAnchor="middle"
                    fontSize="8.5"
                    fontWeight="800"
                    fill="#fff"
                  >
                    NOW
                  </text>
                </g>
              </svg>
            </div>
          )}

          {killSwitchCards.length > 0 ? (
            <div className="ks-grid" aria-label="Kill-switch automation rules">
              {killSwitchCards.map(card => (
                <button
                  key={card.key}
                  type="button"
                  className="ks-card"
                  onClick={() => onJump('plugs', card.plugName)}
                >
                  <div className="ks-card-head">
                    <span className="ks-card-title">
                      <strong>{card.plugName}</strong>
                      {card.ruleName !== null && <small className="ks-rule-name">{card.ruleName}</small>}
                    </span>
                    <span className="ks-card-pills">
                      {card.overridden && <span className="pill blue">Override</span>}
                      <span className={`pill ${card.tone}`}>{card.stateLabel}</span>
                    </span>
                  </div>
                  <div className="ks-card-meta">
                    Auto-off below <strong>{card.thresholdWatts} W</strong> after{' '}
                    <strong>{card.holdoffText}</strong> · Live:{' '}
                    <span className="mono">
                      {card.livePowerWatts !== null ? `${card.livePowerWatts.toFixed(1)} W` : '—'}
                    </span>
                  </div>
                </button>
              ))}
            </div>
          ) : (
            <p className="muted-empty ks-empty-note">No idle kill-switch rules configured.</p>
          )}
        </div>
      </section>

      <FloatingTooltip tooltip={activeTooltip} />
    </div>
  );
}
