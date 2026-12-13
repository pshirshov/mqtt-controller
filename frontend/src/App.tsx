import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ConnectionIndicator, healthLabel } from './ConnectionIndicator';
import { DecisionLogDrawer, type LogDrawerTarget } from './DecisionLogDrawer';
import { EnergyHeating, EnergyPlugs } from './Energy';
import { HeatingView } from './HeatingView';
import { LightsView } from './LightsView';
import { Overview, type NavPage } from './Overview';
import { PlugsView } from './PlugsView';
import { fetchProvisioningSummary, Provisioning, type ProvisioningSummary } from './Provisioning';
import { SchedulesView } from './SchedulesView';
import { heatPumpHistory, totalPlugEnergyKwh } from './energy';
import { label } from './format';
import { DashboardClient } from './store';
import { useTheme, type ThemePreference } from './theme';

function currentPage(): NavPage {
  const hash = window.location.hash.slice(1);
  if (
    hash === 'overview'
    || hash === 'lights'
    || hash === 'plugs'
    || hash === 'heating'
    || hash === 'schedules'
    || hash === 'energy/plugs'
    || hash === 'energy/heating'
    || hash === 'provisioning'
  ) {
    return hash;
  }
  return 'overview';
}

const THEME_OPTIONS: { value: ThemePreference; label: string }[] = [
  { value: 'auto', label: 'Auto' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

function ThemeSwitcher({
  preference,
  onChange,
  compact = false,
}: {
  preference: ThemePreference;
  onChange: (next: ThemePreference) => void;
  compact?: boolean;
}) {
  return <div className={`theme-switcher${compact ? ' compact' : ''}`} role="group" aria-label="Color theme">
    {THEME_OPTIONS.map(option => (
      <button
        key={option.value}
        type="button"
        className="theme-opt"
        aria-pressed={preference === option.value}
        onClick={() => onChange(option.value)}
      >
        {option.label}
      </button>
    ))}
  </div>;
}

export function App({ client }: { client: DashboardClient }) {
  const state = useSyncExternalStore(client.subscribe, client.getSnapshot);
  const { preference: themePref, setPreference: setThemePref } = useTheme();
  const [page, setPage] = useState<NavPage>(currentPage);
  const [search, setSearch] = useState('');
  const [logDrawer, setLogDrawer] = useState<LogDrawerTarget | null>(null);
  const [provSummary, setProvSummary] = useState<ProvisioningSummary | null>(null);
  const internalNavRef = useRef(false);

  const navigate = useCallback((next: NavPage, initialSearch = '') => {
    setSearch(initialSearch);
    setPage(next);
    if (window.location.hash !== `#${next}`) {
      internalNavRef.current = true;
      window.location.hash = next;
    }
    window.scrollTo({ top: 0, behavior: 'instant' });
  }, []);

  useEffect(() => {
    const onHash = () => {
      if (internalNavRef.current) {
        internalNavRef.current = false;
        return;
      }
      setPage(currentPage());
      setSearch('');
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  // Load 24h histories relevant to the active view (and Overview KPIs)
  useEffect(() => {
    if (!state.ready) return;
    if (page === 'lights' || page === 'schedules' || page === 'provisioning') return;

    const refresh = () => {
      if (page === 'overview') {
        client.loadHeatingEnergy();
        for (const plug of state.plugs) client.loadPlugPowerHistory(plug.value.device);
      } else if (page === 'plugs' || page === 'energy/plugs') {
        for (const plug of state.plugs) client.loadPlugPowerHistory(plug.value.device);
      } else if (page === 'heating' || page === 'energy/heating') {
        client.loadHeatingEnergy();
        for (const zone of state.heating) {
          for (const valve of zone.value.trvs) client.loadHistory(valve.device);
        }
      }
    };
    refresh();
    const timer = window.setInterval(refresh, 60_000);
    return () => window.clearInterval(timer);
    // Device membership changes only with a new full snapshot/deployment.
  }, [client, page, state.ready]);

  // Background provisioning attention count fetch when not on #provisioning (pauses when tab is hidden)
  useEffect(() => {
    if (page === 'provisioning') return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function pollSummary() {
      if (controller.signal.aborted || document.hidden) return;
      const summary = await fetchProvisioningSummary(controller.signal);
      if (!controller.signal.aborted && summary !== null) setProvSummary(summary);
      if (!controller.signal.aborted && !document.hidden) {
        timer = setTimeout(() => { void pollSummary(); }, 60_000);
      }
    }

    const onVisibility = () => {
      if (document.hidden) clearTimeout(timer);
      else void pollSummary();
    };
    document.addEventListener('visibilitychange', onVisibility);
    if (!document.hidden) void pollSummary();
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [page]);

  const onRooms = state.rooms.filter(r => r.value.actual_value === 'on').length;
  const onPlugs = state.plugs.filter(p => p.value.actual_value?.on === true).length;
  const totalValves = state.heating.reduce((sum, z) => sum + z.value.trvs.length, 0);
  const demandZones = state.heating.filter(z => z.value.target_value === 'heating').length;
  const scheduledLightGroups = state.rooms.filter(
    r => r.value.schedule.slots.length > 0
      || r.value.motion_rules.length > 0
      || r.value.timed_actions.length > 0,
  ).length;
  const scheduledPlugCount = state.plugs.filter(
    p => p.value.schedule.timed_actions.length > 0
      || p.value.kill_switch_rules.length > 0
      || p.value.schedule.kill_switch != null,
  ).length;
  const scheduledTotal = totalValves + scheduledLightGroups + scheduledPlugCount;
  const plugEnergyKwh = totalPlugEnergyKwh(state.plugs, state.plugHistories);
  const hpHist = state.heatingEnergy.data !== null ? heatPumpHistory(state.heatingEnergy.data) : null;
  const hpEnergyKwh = hpHist?.consumed_energy_kwh ?? null;
  const provAttention = provSummary?.attention ?? 0;

  const query = search.trim().toLowerCase();
  const matches = (...values: string[]) => query === '' || values.some(v => label(v).toLowerCase().includes(query) || v.toLowerCase().includes(query));
  const filteredPlugsForEnergy = state.plugs.filter(p => matches(p.value.device, p.value.display_name ?? '', p.value.room ?? ''));
  const filteredZonesForEnergy = state.heating.filter(z => matches(z.value.name, z.value.relay_device, ...z.value.trvs.map(v => v.device)));

  const pageMeta: Record<NavPage, { eyebrow: string; title: string; subtitle: string }> = {
    overview: {
      eyebrow: 'HOME AT A GLANCE',
      title: 'Overview',
      subtitle: state.receivedAt === null
        ? 'Connecting to your home…'
        : `Live status across ${state.rooms.length} light groups, ${state.plugs.length} plugs & ${totalValves} radiator valves`,
    },
    lights: {
      eyebrow: 'HOME CONTROLS',
      title: 'Lights',
      subtitle: state.receivedAt === null
        ? 'Connecting to your home…'
        : `${onRooms} of ${state.rooms.length} groups on · ${state.lights.length} bulbs`,
    },
    plugs: {
      eyebrow: 'HOME CONTROLS',
      title: 'Smart Plugs',
      subtitle: state.receivedAt === null
        ? 'Connecting to your home…'
        : `${onPlugs} plugs on · ${state.plugs.length} total · ${plugEnergyKwh === null ? '—' : plugEnergyKwh.toFixed(2)} kWh last 24h`,
    },
    heating: {
      eyebrow: 'HOME CONTROLS',
      title: 'Heating',
      subtitle: state.receivedAt === null
        ? 'Connecting to your home…'
        : `${demandZones} zones requesting heat · ${totalValves} radiator valves`,
    },
    schedules: {
      eyebrow: 'HOME CONTROLS',
      title: 'Schedules',
      subtitle: state.receivedAt === null
        ? 'Connecting to your home…'
        : `${totalValves} radiator valves · ${scheduledLightGroups} light groups · ${scheduledPlugCount} plug automations`,
    },
    'energy/plugs': {
      eyebrow: 'HOME ENERGY',
      title: 'Energy · Plugs',
      subtitle: state.receivedAt === null
        ? 'Connecting to your home…'
        : `${plugEnergyKwh === null ? '—' : `${plugEnergyKwh.toFixed(2)} kWh`} last 24h across ${state.plugs.length} plugs`,
    },
    'energy/heating': {
      eyebrow: 'HOME ENERGY',
      title: 'Energy · Heating',
      subtitle: 'Heat pump electricity correlated with zone relay swimlanes & valve temperatures · last 24h',
    },
    provisioning: {
      eyebrow: 'MAINTENANCE',
      title: 'Provisioning',
      subtitle: 'See how device settings and stored scenes compare with your Nix configuration.',
    },
  };

  const meta = pageMeta[page];
  const connStatus = healthLabel(state.health);
  const connHealthy = connStatus === 'Connected';

  const openEntityLog = useCallback((entity: string, title: string) => {
    setLogDrawer({ entity, title });
  }, []);
  const openLiveLog = useCallback(() => {
    setLogDrawer({ entity: null, title: 'Live Decision & Event Log' });
  }, []);

  const mobileTabs: { id: NavPage; label: string; badge?: string; warn?: boolean }[] = [
    { id: 'overview', label: 'Overview' },
    { id: 'lights', label: 'Lights' },
    { id: 'plugs', label: 'Plugs' },
    { id: 'heating', label: 'Heating' },
    { id: 'schedules', label: 'Schedules' },
    { id: 'energy/plugs', label: 'Energy · Plugs' },
    { id: 'energy/heating', label: 'Energy · Heat' },
    { id: 'provisioning', label: 'Provisioning', badge: provAttention > 0 ? String(provAttention) : undefined, warn: provAttention > 0 },
  ];

  return <>
    <div className="mobile-bar">
      <div className="mobile-bar-top">
        <a className="mobile-brand" href="#overview" onClick={e => { e.preventDefault(); navigate('overview'); }}>
          <span className="brand-mark brand-mark-sm">h.</span>
          <span>HOME<span className="mobile-brand-suffix"> · MQTT</span></span>
        </a>
        <div className="mobile-bar-right">
          <span className={`mobile-conn ${connHealthy ? 'ok' : 'warn'}`} aria-label={`Connection: ${connStatus}`}>
            ● {connStatus}
          </span>
          <ThemeSwitcher preference={themePref} onChange={setThemePref} compact />
        </div>
      </div>
      <nav className="mobile-tabs" aria-label="Mobile navigation">
        {mobileTabs.map(tab => (
          <a
            key={tab.id}
            href={`#${tab.id}`}
            className="mobile-tab"
            aria-current={page === tab.id ? 'page' : undefined}
            onClick={event => { event.preventDefault(); navigate(tab.id); }}
          >
            <span>{tab.label}</span>
            {tab.badge !== undefined && <span className={`mobile-tab-badge${tab.warn ? ' warn' : ''}`}>{tab.badge}</span>}
          </a>
        ))}
      </nav>
    </div>

    <div className="shell">
      <aside className="sidebar">
        <a className="brand" href="#overview" onClick={event => { event.preventDefault(); navigate('overview'); }}>
          <span className="brand-mark">h.</span>
          <span>HOME<small>MQTT controller</small></span>
        </a>

        <div className="nav-sec">Home</div>
        <nav aria-label="Home navigation">
          <a
            href="#overview"
            className="nav-btn"
            aria-current={page === 'overview' ? 'page' : undefined}
            onClick={event => { event.preventDefault(); navigate('overview'); }}
          >
            <span>Overview</span>
            <span className={`nav-count${onRooms > 0 ? ' on' : ''}`}>{onRooms} on</span>
          </a>
        </nav>

        <div className="nav-sec">Controls</div>
        <nav aria-label="Main navigation">
          <a
            href="#lights"
            className="nav-btn"
            aria-current={page === 'lights' ? 'page' : undefined}
            onClick={event => { event.preventDefault(); navigate('lights'); }}
          >
            <span>Lights</span>
            <span className="nav-count">{state.rooms.length}</span>
          </a>
          <a
            href="#plugs"
            className="nav-btn"
            aria-current={page === 'plugs' ? 'page' : undefined}
            onClick={event => { event.preventDefault(); navigate('plugs'); }}
          >
            <span>Plugs</span>
            <span className="nav-count">{onPlugs}/{state.plugs.length}</span>
          </a>
          <a
            href="#heating"
            className="nav-btn"
            aria-current={page === 'heating' ? 'page' : undefined}
            onClick={event => { event.preventDefault(); navigate('heating'); }}
          >
            <span>Heating</span>
            <span className="nav-count">{totalValves} TRVs</span>
          </a>
          <a
            href="#schedules"
            className="nav-btn"
            aria-current={page === 'schedules' ? 'page' : undefined}
            onClick={event => { event.preventDefault(); navigate('schedules'); }}
          >
            <span>Schedules</span>
            <span className="nav-count">{scheduledTotal > 0 ? scheduledTotal : '24h'}</span>
          </a>
        </nav>

        <div className="nav-sec">Energy</div>
        <nav aria-label="Energy navigation">
          <a
            href="#energy/plugs"
            aria-label="Energy: Plugs"
            className="nav-btn"
            aria-current={page === 'energy/plugs' ? 'page' : undefined}
            onClick={event => { event.preventDefault(); navigate('energy/plugs'); }}
          >
            <span>Plugs</span>
            {plugEnergyKwh !== null && <span className="nav-count">{plugEnergyKwh.toFixed(1)} kWh</span>}
          </a>
          <a
            href="#energy/heating"
            aria-label="Energy: Heating"
            className="nav-btn"
            aria-current={page === 'energy/heating' ? 'page' : undefined}
            onClick={event => { event.preventDefault(); navigate('energy/heating'); }}
          >
            <span>Heating</span>
            {hpEnergyKwh !== null && <span className="nav-count">{hpEnergyKwh.toFixed(1)} kWh</span>}
          </a>
        </nav>

        <div className="nav-sec">Maintenance</div>
        <nav aria-label="Maintenance navigation">
          <a
            href="#provisioning"
            className="nav-btn"
            aria-current={page === 'provisioning' ? 'page' : undefined}
            onClick={event => { event.preventDefault(); navigate('provisioning'); }}
          >
            <span>Provisioning</span>
            {provAttention > 0 && <span className="nav-count warn">{provAttention}</span>}
          </a>
        </nav>

        <div className="sidebar-foot">
          <div className="sidebar-foot-status">
            <span className={`foot-dot ${connHealthy ? 'ok' : 'warn'}`} aria-hidden="true" />
            <span>{connStatus}</span>
          </div>
          <div className="sidebar-foot-sub">Live TASS state &amp; controls</div>
        </div>
      </aside>

      <main>
        <header className="page-head">
          <div className="page-head-titles">
            <div className="eyebrow">{meta.eyebrow}</div>
            <h1>{meta.title}</h1>
            <p className="sub">{meta.subtitle}</p>
          </div>
          <div className="head-right">
            <button type="button" className="button sm" onClick={openLiveLog}>
              Decision Log (Live){state.recentEvents.length > 0 ? ` · ${state.recentEvents.length}` : ''}
            </button>
            <ConnectionIndicator health={state.health} retry={() => client.connection.retry()} />
            <div className="desktop-theme-wrap">
              <ThemeSwitcher preference={themePref} onChange={setThemePref} />
            </div>
          </div>
        </header>

        {!state.ready && page !== 'provisioning' && (
          <div className="connection-banner" role="status">
            <span>{connStatus}</span> ·{' '}
            {state.receivedAt === null
              ? 'Waiting for the controller. Controls will be available once state is received.'
              : 'Showing last known device state. Controls are paused until the connection is verified.'}
          </div>
        )}

        {(page === 'energy/plugs' || page === 'energy/heating') && (
          <div className="toolbar">
            <div className="search-wrap">
              <input
                className="search-input"
                type="search"
                aria-label={page === 'energy/plugs' ? 'Search plug energy' : 'Search heating energy'}
                placeholder={page === 'energy/plugs' ? 'Filter plugs or rooms…' : 'Filter zones or valves…'}
                value={search}
                onChange={event => setSearch(event.target.value)}
              />
            </div>
          </div>
        )}

        {page === 'provisioning' ? (
          <Provisioning onSummary={setProvSummary} />
        ) : state.receivedAt === null ? (
          <div className="grid-auto" aria-label="Loading devices">
            {[1, 2, 3, 4, 5, 6].map(index => <div key={index} className="skeleton" />)}
          </div>
        ) : page === 'overview' ? (
          <Overview
            state={state}
            provisioning={provSummary}
            onNavigate={next => navigate(next)}
            onJumpRoom={(targetPage, roomQuery) => navigate(targetPage, roomQuery)}
            onOpenLiveLog={openLiveLog}
          />
        ) : page === 'lights' ? (
          <LightsView
            rooms={state.rooms}
            lights={state.lights}
            commands={state.commands}
            live={state.ready}
            search={search}
            onSearchChange={setSearch}
            client={client}
            onOpenLog={openEntityLog}
            onOpenSchedules={() => navigate('schedules')}
          />
        ) : page === 'plugs' ? (
          <PlugsView
            allPlugs={state.plugs}
            plugHistories={state.plugHistories}
            commands={state.commands}
            live={state.ready}
            search={search}
            onSearchChange={setSearch}
            client={client}
            onOpenLog={openEntityLog}
            onOpenSchedules={() => navigate('schedules')}
          />
        ) : page === 'heating' ? (
          <HeatingView
            zones={state.heating}
            histories={state.histories}
            live={state.ready}
            search={search}
            onSearchChange={setSearch}
            client={client}
            onOpenLog={openEntityLog}
            onOpenSchedules={() => navigate('schedules')}
          />
        ) : page === 'schedules' ? (
          <SchedulesView
            state={state}
            onJump={(targetPage, queryText) => navigate(targetPage, queryText)}
          />
        ) : page === 'energy/plugs' ? (
          <EnergyPlugs state={state} plugs={filteredPlugsForEnergy} client={client} />
        ) : (
          <EnergyHeating state={state} zones={filteredZonesForEnergy} query={query} client={client} />
        )}

        {page !== 'provisioning' && (
          <footer className="page-footer">
            Requested state is what the controller wants. Reported state is what the device last confirmed.
          </footer>
        )}
      </main>
    </div>

    <DecisionLogDrawer
      target={logDrawer}
      state={state}
      client={client}
      onClose={() => setLogDrawer(null)}
    />
  </>;
}
