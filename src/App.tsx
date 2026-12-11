import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Globe,
  RefreshCw,
  Server,
  SlidersHorizontal,
} from 'lucide-react';
import {
  AccessDeniedScreen,
  ClerkGate,
  type ClerkSessionBridge,
} from './components/ClerkGate';
import { ConnectSettingsView } from './components/ConnectSettingsView';
import { InstanceTable } from './components/InstanceTable';
import { LaunchForm } from './components/LaunchForm';
import { RegionsView } from './components/RegionsView';
import type {
  AwsRegionInfo,
  BackgroundJob,
  ConnectPreferences,
  ControllerStatus,
  LaunchTemplateItem,
  OperatorProfile,
  RegionSyncOutcome,
  SpotInstanceRecord,
} from './types/spot';
import {
  computeFleetMetrics,
  formatCountdown,
  getRegionMetadata,
} from './utils/spotFleet';

type ActiveSection = 'fleet' | 'regions' | 'connect';

const PREFS_STORAGE_KEY = 'spotpulse_connect_prefs_v1';

const DEFAULT_PREFS: ConnectPreferences = {
  mode: 'ip',
  sshUser: 'ubuntu',
  port: 22,
};

function loadConnectPrefs(): ConnectPreferences {
  try {
    const raw = window.localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return DEFAULT_PREFS;
    const parsed = JSON.parse(raw) as Partial<ConnectPreferences>;
    const validModes = ['ip', 'ssh', 'host_port', 'rdp'];
    return {
      mode: validModes.includes(String(parsed.mode))
        ? (parsed.mode as ConnectPreferences['mode'])
        : 'ip',
      sshUser:
        typeof parsed.sshUser === 'string' && parsed.sshUser.trim()
          ? parsed.sshUser
          : 'ubuntu',
      port:
        typeof parsed.port === 'number' && parsed.port >= 1 && parsed.port <= 65535
          ? parsed.port
          : 22,
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

function SpotPulseConsole({ bridge }: { bridge: ClerkSessionBridge }) {
  const [section, setSection] = useState<ActiveSection>('fleet');
  const [status, setStatus] = useState<ControllerStatus | null>(null);
  const [regions, setRegions] = useState<AwsRegionInfo[]>([]);
  const [jobs, setJobs] = useState<BackgroundJob[]>([]);
  const [selectedRegion, setSelectedRegion] = useState('ap-south-1');
  const [regionScope, setRegionScope] = useState<'all' | 'selected'>('all');
  const [instances, setInstances] = useState<SpotInstanceRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [isRefreshingRegions, setIsRefreshingRegions] = useState(false);
  const [isSyncingAll, setIsSyncingAll] = useState(false);
  const [syncingRegionCode, setSyncingRegionCode] = useState<string | null>(null);
  const [isLaunching, setIsLaunching] = useState(false);
  const [isTerminatingAll, setIsTerminatingAll] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [bannerNotice, setBannerNotice] = useState<string | null>(null);
  const [accessDeniedMsg, setAccessDeniedMsg] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [connectPrefs, setConnectPrefs] = useState<ConnectPreferences>(loadConnectPrefs);
  const [operatorProfile, setOperatorProfile] = useState<OperatorProfile | null>(null);
  const [regionTemplates, setRegionTemplates] = useState<LaunchTemplateItem[]>([]);
  const [selectedTemplateId, setSelectedTemplateId] = useState('');
  const [loadingTemplates, setLoadingTemplates] = useState(false);
  const [isAddingTemplate, setIsAddingTemplate] = useState(false);
  const prefsHydratedRef = useRef(false);
  const templateReqSeqRef = useRef(0);
  const getAuthTokenRef = useRef(bridge.getAuthToken);
  getAuthTokenRef.current = bridge.getAuthToken;

  const buildHeaders = useCallback(async (): Promise<Record<string, string>> => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const token = await getAuthTokenRef.current();
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    return headers;
  }, []);

  const persistPreferencesToDb = useCallback(
    async (prefs: ConnectPreferences, defaultRegion: string) => {
      try {
        const headers = await buildHeaders();
        await fetch('/api/preferences', {
          method: 'PUT',
          headers,
          keepalive: true,
          body: JSON.stringify({
            mode: prefs.mode,
            sshUser: prefs.sshUser,
            port: prefs.port,
            defaultRegion,
          }),
        });
      } catch {
        // Keep local preference state even if background DB sync fails transiently
      }
    },
    [buildHeaders]
  );

  const updateConnectPrefs = (next: ConnectPreferences) => {
    setConnectPrefs(next);
    try {
      window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Ignore storage quota errors
    }
    void persistPreferencesToDb(next, selectedRegion);
  };

  const handleSelectRegion = (nextRegion: string) => {
    setSelectedRegion(nextRegion);
    void persistPreferencesToDb(connectPrefs, nextRegion);
  };

  const showTransientNotice = useCallback((msg: string) => {
    setBannerNotice(msg);
    window.setTimeout(() => {
      setBannerNotice((prev) => (prev === msg ? null : prev));
    }, 4500);
  }, []);

  const fetchTemplatesForRegion = useCallback(
    async (regionCode: string, forceRefresh = false) => {
      const seq = ++templateReqSeqRef.current;
      setLoadingTemplates(true);
      const abortCtrl = new AbortController();
      const timeoutId = window.setTimeout(() => abortCtrl.abort(), 15_000);
      try {
        const headers = await buildHeaders();
        const url = `/api/templates?region=${encodeURIComponent(regionCode)}${
          forceRefresh ? '&refresh=1' : ''
        }`;
        const res = await fetch(url, { headers, signal: abortCtrl.signal });
        if (seq !== templateReqSeqRef.current) return;
        if (!res.ok) {
          const errJson = (await res.json().catch(() => ({}))) as { error?: string };
          setRegionTemplates([]);
          setSelectedTemplateId('');
          if (errJson.error) setBannerError(errJson.error);
          return;
        }
        const json = (await res.json()) as { templates?: LaunchTemplateItem[] };
        const items = json.templates ?? [];
        setRegionTemplates(items);
        setSelectedTemplateId((prev) => {
          if (items.some((t) => t.templateId === prev)) return prev;
          return items[0]?.templateId ?? '';
        });
      } catch {
        if (seq === templateReqSeqRef.current) {
          setRegionTemplates([]);
          setSelectedTemplateId('');
        }
      } finally {
        window.clearTimeout(timeoutId);
        if (seq === templateReqSeqRef.current) {
          setLoadingTemplates(false);
        }
      }
    },
    [buildHeaders]
  );

  useEffect(() => {
    void fetchTemplatesForRegion(selectedRegion, false);
  }, [selectedRegion, fetchTemplatesForRegion]);

  const fetchAll = useCallback(
    async (silent = false, refreshRegionsFlag = false) => {
      if (!silent) setRefreshing(true);
      try {
        const headers = await buildHeaders();
        const [statusRes, regionsRes, instRes, jobsRes] = await Promise.all([
          fetch('/api/status', { headers }),
          fetch(`/api/regions${refreshRegionsFlag ? '?refresh=1' : ''}`, { headers }),
          fetch('/api/instances?region=all', { headers }),
          fetch('/api/jobs', { headers }),
        ]);

        if (statusRes.status === 403 || regionsRes.status === 403) {
          const errJson = (await (statusRes.status === 403 ? statusRes : regionsRes).json()) as {
            error?: string;
          };
          setAccessDeniedMsg(
            errJson.error || 'Your account is not on the approved operator allowlist.'
          );
          return;
        }

        if (!statusRes.ok) {
          const errJson = (await statusRes.json().catch(() => ({}))) as { error?: string };
          throw new Error(errJson.error || 'Unable to reach SpotPulse backend.');
        }

        const statusData = (await statusRes.json()) as ControllerStatus;
        setStatus(statusData);
        setAccessDeniedMsg(null);

        if (regionsRes.ok) {
          const regJson = (await regionsRes.json()) as { regions?: AwsRegionInfo[] };
          const loadedRegions = regJson.regions ?? [];
          setRegions(loadedRegions);
          setSelectedRegion((prev) => {
            if (loadedRegions.some((r) => r.regionCode === prev && r.allowed)) {
              return prev;
            }
            const firstAllowed = loadedRegions.find((r) => r.allowed);
            return firstAllowed ? firstAllowed.regionCode : statusData.sourceRegion;
          });
        }

        if (jobsRes.ok) {
          const jobJson = (await jobsRes.json()) as { jobs?: BackgroundJob[] };
          setJobs(jobJson.jobs ?? []);
        }

        if (instRes.ok) {
          const instJson = (await instRes.json()) as { instances?: SpotInstanceRecord[] };
          setInstances(instJson.instances ?? []);
        } else {
          const errJson = (await instRes.json().catch(() => ({}))) as { error?: string };
          throw new Error(errJson.error || 'Failed to load instances.');
        }

        setBannerError(null);
      } catch (err) {
        setBannerError(
          err instanceof Error ? err.message : 'Unable to sync multi-region fleet.'
        );
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [buildHeaders]
  );

  useEffect(() => {
    void fetchAll(false, false);
  }, [fetchAll]);

  useEffect(() => {
    if (prefsHydratedRef.current) return;
    let active = true;
    (async () => {
      try {
        const headers = await buildHeaders();
        const res = await fetch('/api/auth/recognize', {
          method: 'POST',
          headers,
        });
        if (!res.ok || !active) return;
        const json = (await res.json()) as {
          operator?: OperatorProfile | null;
          isFirstLogin?: boolean;
          preferences?: {
            mode?: ConnectPreferences['mode'];
            sshUser?: string;
            port?: number;
            defaultRegion?: string;
          };
        };
        if (!active) return;
        prefsHydratedRef.current = true;

        if (json.operator) {
          setOperatorProfile(json.operator);
          const displayLabel = json.operator.fullName || json.operator.email;
          showTransientNotice(
            json.isFirstLogin
              ? `Welcome, ${displayLabel} — your account is now recognized and saved.`
              : `Welcome back, ${displayLabel}.`
          );
        }

        const p = json.preferences;
        if (p) {
          const nextPrefs: ConnectPreferences = {
            mode: p.mode ?? DEFAULT_PREFS.mode,
            sshUser: p.sshUser || DEFAULT_PREFS.sshUser,
            port: typeof p.port === 'number' ? p.port : DEFAULT_PREFS.port,
          };
          setConnectPrefs(nextPrefs);
          try {
            window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(nextPrefs));
          } catch {
            // Ignore storage quota errors
          }
          if (p.defaultRegion) {
            setSelectedRegion(p.defaultRegion);
          }
        }
      } catch {
        // Ignore recognition failures transiently
      }
    })();
    return () => {
      active = false;
    };
  }, [buildHeaders]);

  const hasActiveBackgroundWork = useMemo(
    () =>
      instances.some((i) => i.state === 'pending') ||
      jobs.some((j) => j.status === 'running'),
    [instances, jobs]
  );

  useEffect(() => {
    const pollMs = hasActiveBackgroundWork ? 1500 : 10000;
    const id = window.setInterval(() => {
      void fetchAll(true, false);
    }, pollMs);
    return () => window.clearInterval(id);
  }, [fetchAll, hasActiveBackgroundWork]);

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  const handleRefreshTemplates = async (regionCode: string) => {
    await fetchTemplatesForRegion(regionCode, true);
    showTransientNotice(
      `Detected Launch Templates in ${getRegionMetadata(regionCode).displayName} (${regionCode}).`
    );
  };

  const handleAddTemplate = async (payload: {
    templateId: string;
    region: string;
    label: string;
  }): Promise<boolean> => {
    setIsAddingTemplate(true);
    setBannerError(null);
    try {
      const headers = await buildHeaders();
      const res = await fetch('/api/templates', {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });
      const json = (await res.json()) as {
        template?: LaunchTemplateItem;
        templates?: LaunchTemplateItem[];
        error?: string;
      };
      if (!res.ok) {
        setBannerError(json.error || 'Could not add Launch Template ID.');
        return false;
      }
      if (json.templates) {
        setRegionTemplates(json.templates);
      }
      if (json.template?.templateId) {
        setSelectedTemplateId(json.template.templateId);
      }
      showTransientNotice(
        `Saved template ${json.template?.templateId ?? payload.templateId} for ${getRegionMetadata(payload.region).displayName}.`
      );
      await fetchAll(true, false);
      return true;
    } catch {
      setBannerError('Network error while adding Launch Template ID.');
      return false;
    } finally {
      setIsAddingTemplate(false);
    }
  };

  const handleDeleteTemplate = async (templateId: string, region: string) => {
    setBannerError(null);
    try {
      const headers = await buildHeaders();
      const res = await fetch(
        `/api/templates/${encodeURIComponent(templateId)}?region=${encodeURIComponent(region)}`,
        {
          method: 'DELETE',
          headers,
        }
      );
      const json = (await res.json()) as {
        templates?: LaunchTemplateItem[];
        error?: string;
      };
      if (!res.ok) {
        setBannerError(json.error || 'Could not remove custom template.');
        return;
      }
      const next = json.templates ?? [];
      setRegionTemplates(next);
      setSelectedTemplateId((prev) =>
        prev === templateId ? (next[0]?.templateId ?? '') : prev
      );
      showTransientNotice(`Removed saved template ${templateId}.`);
      await fetchAll(true, false);
    } catch {
      setBannerError('Network error while removing custom template.');
    }
  };

  const handleRefreshRegions = async () => {
    setIsRefreshingRegions(true);
    await Promise.all([
      fetchAll(true, true),
      fetchTemplatesForRegion(selectedRegion, true),
    ]);
    setIsRefreshingRegions(false);
    showTransientNotice('Refreshed allowed AWS regions and Launch Templates.');
  };

  const handleSyncAllAllowed = async (
    sourceTemplateIdOverride?: string,
    sourceRegionOverride?: string
  ) => {
    setIsSyncingAll(true);
    setBannerError(null);
    try {
      const headers = await buildHeaders();
      const bodyPayload: Record<string, string> = {};
      if (sourceTemplateIdOverride) {
        bodyPayload.sourceTemplateId = sourceTemplateIdOverride;
      }
      if (sourceRegionOverride) {
        bodyPayload.sourceRegion = sourceRegionOverride;
      }
      const res = await fetch('/api/regions/sync', {
        method: 'POST',
        headers,
        keepalive: true,
        body: JSON.stringify(bodyPayload),
      });
      const json = (await res.json()) as {
        queued?: boolean;
        message?: string;
        outcomes?: RegionSyncOutcome[];
        regions?: AwsRegionInfo[];
        error?: string;
      };
      if (!res.ok) {
        setBannerError(json.error || 'Failed to replicate Launch Template.');
        return;
      }
      if (json.regions) setRegions(json.regions);
      if (json.queued) {
        showTransientNotice(
          json.message ||
            'Copying Launch Template in the background on the server — safe to close this tab.'
        );
      } else {
        const synced = (json.outcomes ?? []).filter(
          (o) => o.status === 'synced' || o.status === 'source'
        ).length;
        const failed = (json.outcomes ?? []).filter((o) => o.status === 'error').length;
        showTransientNotice(
          failed > 0
            ? `Template synced across ${synced} regions (${failed} failed).`
            : `Launch Template copied to all ${synced} allowed AWS regions.`
        );
      }
      await Promise.all([
        fetchAll(true, false),
        fetchTemplatesForRegion(selectedRegion, true),
      ]);
    } catch {
      setBannerError('Network error while copying Launch Template across regions.');
    } finally {
      setIsSyncingAll(false);
    }
  };

  const handleSyncSingleRegion = async (
    regionCode: string,
    sourceTemplateIdOverride?: string,
    sourceRegionOverride?: string
  ) => {
    setSyncingRegionCode(regionCode);
    setBannerError(null);
    try {
      const headers = await buildHeaders();
      const bodyPayload: Record<string, unknown> = { regions: [regionCode] };
      if (sourceTemplateIdOverride) {
        bodyPayload.sourceTemplateId = sourceTemplateIdOverride;
      }
      if (sourceRegionOverride) {
        bodyPayload.sourceRegion = sourceRegionOverride;
      }
      const res = await fetch('/api/regions/sync', {
        method: 'POST',
        headers,
        keepalive: true,
        body: JSON.stringify(bodyPayload),
      });
      const json = (await res.json()) as {
        queued?: boolean;
        outcomes?: RegionSyncOutcome[];
        regions?: AwsRegionInfo[];
        error?: string;
      };
      if (!res.ok) {
        setBannerError(json.error || `Failed to sync template to ${regionCode}.`);
        return;
      }
      if (json.regions) setRegions(json.regions);
      if (json.queued) {
        showTransientNotice(
          `Syncing ${getRegionMetadata(regionCode).displayName} on the server — safe to close this tab.`
        );
      } else {
        const outcome = json.outcomes?.[0];
        if (outcome?.status === 'error') {
          setBannerError(outcome.message);
        } else {
          showTransientNotice(
            `Launch Template copied to ${getRegionMetadata(regionCode).displayName} (${regionCode}).`
          );
        }
      }
      await fetchAll(true, false);
    } catch {
      setBannerError(`Network error while syncing template to ${regionCode}.`);
    } finally {
      setSyncingRegionCode(null);
    }
  };

  const handleLaunch = async (payload: {
    region: string;
    count: number;
    durationMinutes: number;
    label: string;
    templateId?: string;
    templateSourceRegion?: string;
  }) => {
    setIsLaunching(true);
    setBannerError(null);
    try {
      const headers = await buildHeaders();
      const res = await fetch('/api/instances/launch', {
        method: 'POST',
        headers,
        keepalive: true,
        body: JSON.stringify(payload),
      });
      const json = (await res.json()) as {
        launched?: SpotInstanceRecord[];
        error?: string;
      };
      if (!res.ok) {
        setBannerError(json.error || 'Launch failed.');
        return;
      }
      const count = json.launched?.length ?? payload.count;
      const city = getRegionMetadata(payload.region).displayName;
      showTransientNotice(
        `Launched ${count} Spot ${count === 1 ? 'instance' : 'instances'} in ${city} (${payload.region}) with a ${payload.durationMinutes}-minute server timer.`
      );
      await fetchAll(true, false);
    } catch {
      setBannerError('Network error while launching Spot instances.');
    } finally {
      setIsLaunching(false);
    }
  };

  const handleExtend = async (
    instanceId: string,
    region: string,
    addMinutes: number
  ) => {
    setBusyId(instanceId);
    setBannerError(null);
    try {
      const headers = await buildHeaders();
      const res = await fetch(
        `/api/instances/${encodeURIComponent(instanceId)}/extend`,
        {
          method: 'POST',
          headers,
          keepalive: true,
          body: JSON.stringify({ region, addMinutes }),
        }
      );
      const json = (await res.json()) as { error?: string };
      if (!res.ok) {
        setBannerError(json.error || 'Could not extend timer.');
        return;
      }
      showTransientNotice(`Extended ${instanceId} by +${addMinutes} minutes.`);
      await fetchAll(true, false);
    } catch {
      setBannerError('Network error while extending timer.');
    } finally {
      setBusyId(null);
    }
  };

  const handleTerminate = async (instanceId: string, region: string) => {
    setBusyId(instanceId);
    setBannerError(null);
    try {
      const headers = await buildHeaders();
      const res = await fetch(
        `/api/instances/${encodeURIComponent(instanceId)}/terminate`,
        {
          method: 'POST',
          headers,
          keepalive: true,
          body: JSON.stringify({ region }),
        }
      );
      const json = (await res.json()) as { error?: string };
      if (!res.ok) {
        setBannerError(json.error || 'Could not terminate instance.');
        return;
      }
      showTransientNotice(`Terminated ${instanceId} (${region}).`);
      await fetchAll(true, false);
    } catch {
      setBannerError('Network error while terminating instance.');
    } finally {
      setBusyId(null);
    }
  };

  const handleTerminateAll = async (regionFilter: string) => {
    setIsTerminatingAll(true);
    setBannerError(null);
    try {
      const headers = await buildHeaders();
      const res = await fetch('/api/instances/terminate-all', {
        method: 'POST',
        headers,
        keepalive: true,
        body: JSON.stringify({ region: regionFilter }),
      });
      const json = (await res.json()) as {
        terminatedCount?: number;
        error?: string;
      };
      if (!res.ok) {
        setBannerError(json.error || 'Could not terminate active instances.');
        return;
      }
      showTransientNotice(
        `Terminated ${json.terminatedCount ?? 0} active Spot instances${
          regionFilter === 'all' ? ' across all regions' : ` in ${regionFilter}`
        }.`
      );
      await fetchAll(true, false);
    } catch {
      setBannerError('Network error while terminating instances.');
    } finally {
      setIsTerminatingAll(false);
    }
  };

  const metrics = useMemo(
    () => computeFleetMetrics(instances, nowMs),
    [instances, nowMs]
  );

  const nextShutdown = useMemo(
    () => formatCountdown(metrics.nextTerminationIso, nowMs),
    [metrics.nextTerminationIso, nowMs]
  );

  const allowedRegionsCount = useMemo(
    () => regions.filter((r) => r.allowed).length,
    [regions]
  );

  const syncedRegionsCount = useMemo(
    () =>
      regions.filter(
        (r) =>
          r.allowed &&
          (r.templateSyncState === 'source' || r.templateSyncState === 'synced')
      ).length,
    [regions]
  );

  if (accessDeniedMsg) {
    return (
      <AccessDeniedScreen
        email={bridge.operatorEmail}
        message={accessDeniedMsg}
        onSignOut={bridge.signOut}
      />
    );
  }

  const sectionTitle =
    section === 'fleet'
      ? 'Fleet Control'
      : section === 'regions'
        ? 'Regions & Template Sync'
        : 'Connection Formats';

  const navItems: {
    id: ActiveSection;
    label: string;
    shortLabel: string;
    icon: React.ReactNode;
  }[] = [
    {
      id: 'fleet',
      label: 'Fleet Control',
      shortLabel: 'Fleet',
      icon: <Server className="w-4 h-4" />,
    },
    {
      id: 'regions',
      label: 'Regions & Sync',
      shortLabel: 'Regions',
      icon: <Globe className="w-4 h-4" />,
    },
    {
      id: 'connect',
      label: 'Connection Formats',
      shortLabel: 'Connect',
      icon: <SlidersHorizontal className="w-4 h-4" />,
    },
  ];

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex flex-col lg:flex-row">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex lg:flex-col lg:w-60 lg:shrink-0 bg-white border-r border-slate-200">
        <div className="h-14 px-5 flex items-center border-b border-slate-200">
          <span className="font-display text-base font-bold tracking-tight text-slate-900 whitespace-nowrap">
            SpotPulse
          </span>
        </div>

        <nav className="flex-1 p-3 space-y-1" aria-label="Primary navigation">
          {navItems.map((item) => {
            const active = section === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setSection(item.id)}
                className={`w-full h-10 px-3 rounded-lg flex items-center gap-2.5 text-sm font-medium transition-colors whitespace-nowrap cursor-pointer ${
                  active
                    ? 'bg-slate-900 text-white'
                    : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                }`}
              >
                {item.icon}
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="p-4 border-t border-slate-200 space-y-1 text-xs text-slate-500">
          <div className="font-mono text-slate-700">
            {status?.mode === 'aws' ? 'Live AWS' : 'Sandbox'}{' '}
            <span aria-hidden="true">·</span>{' '}
            {status?.authMode === 'clerk' ? 'Clerk Active' : 'Auth Preview'}
          </div>
          <div className="truncate font-medium text-slate-700">
            {operatorProfile?.fullName ||
              operatorProfile?.email ||
              bridge.operatorEmail ||
              `${syncedRegionsCount}/${allowedRegionsCount} regions synced`}
          </div>
          {operatorProfile?.fullName && (
            <div className="truncate text-slate-500">{operatorProfile.email}</div>
          )}
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Top Bar */}
        <header className="sticky top-0 z-20 bg-white border-b border-slate-200">
          <div className="h-14 px-4 sm:px-6 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 min-w-0">
              <span className="lg:hidden font-display text-base font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0">
                SpotPulse
              </span>
              <div className="hidden lg:flex items-center gap-2 text-sm text-slate-500 whitespace-nowrap">
                <span>{getRegionMetadata(selectedRegion).displayName}</span>
                <span aria-hidden="true">/</span>
                <h1 className="font-semibold text-slate-900">{sectionTitle}</h1>
              </div>
            </div>

            <div className="flex items-center gap-2.5 shrink-0">
              {bridge.userMenu}
              <button
                type="button"
                onClick={() => void fetchAll(false, false)}
                disabled={refreshing}
                aria-label="Refresh fleet"
                className="h-9 px-3 inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
                <span className="hidden sm:inline">Refresh</span>
              </button>
            </div>
          </div>

          <nav
            className="grid grid-cols-3 gap-1 px-3 py-2 border-t border-slate-100 lg:hidden"
            aria-label="Mobile navigation"
          >
            {navItems.map((item) => {
              const active = section === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setSection(item.id)}
                  className={`h-9 px-2 rounded-lg text-xs font-medium text-center whitespace-nowrap transition-colors cursor-pointer ${
                    active
                      ? 'bg-slate-900 text-white'
                      : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                  }`}
                >
                  {item.shortLabel}
                </button>
              );
            })}
          </nav>
        </header>

        <main className="flex-1 w-full max-w-6xl mx-auto px-4 sm:px-6 py-4 sm:py-5 space-y-4 sm:space-y-5">

          {bannerError && (
            <div
              role="alert"
              className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"
            >
              {bannerError}
            </div>
          )}

          {bannerNotice && (
            <div
              role="status"
              className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900"
            >
              {bannerNotice}
            </div>
          )}

          {section === 'fleet' && (
            <>
              <section
                aria-label="Fleet summary"
                className="border border-slate-200 rounded-xl overflow-hidden bg-slate-200 grid grid-cols-2 lg:grid-cols-4 gap-px"
              >
                <div className="bg-white px-4 py-3.5 sm:px-5">
                  <p className="text-xs font-medium text-slate-500">Active Instances</p>
                  <p className="mt-0.5 font-mono text-2xl font-semibold tabular-nums text-slate-900">
                    {metrics.totalActiveCount}
                  </p>
                  <p className="mt-0.5 text-xs text-slate-500 tabular-nums">
                    {metrics.runningCount} running <span aria-hidden="true">·</span>{' '}
                    {metrics.activeRegionsCount}{' '}
                    {metrics.activeRegionsCount === 1 ? 'region' : 'regions'}
                  </p>
                </div>

                <div className="bg-white px-4 py-3.5 sm:px-5">
                  <p className="text-xs font-medium text-slate-500">Public IPs Ready</p>
                  <p className="mt-0.5 font-mono text-2xl font-semibold tabular-nums text-slate-900">
                    {metrics.readyIpCount}
                  </p>
                  <p className="mt-0.5 text-xs text-slate-500">
                    One-click copy enabled
                  </p>
                </div>

                <div className="bg-white px-4 py-3.5 sm:px-5">
                  <p className="text-xs font-medium text-slate-500">Next Auto-Terminate</p>
                  <p
                    className={`mt-0.5 font-mono text-2xl font-semibold tabular-nums ${
                      metrics.nextTerminationIso && nextShutdown.isUrgent
                        ? 'text-amber-700'
                        : 'text-slate-900'
                    }`}
                  >
                    {metrics.nextTerminationIso ? nextShutdown.text : '—'}
                  </p>
                  <p className="mt-0.5 text-xs text-slate-500 font-mono truncate">
                    {metrics.nextTerminationId ?? 'No active timer'}
                  </p>
                </div>

                <div className="bg-white px-4 py-3.5 sm:px-5">
                  <p className="text-xs font-medium text-slate-500">Allowed Regions</p>
                  <p className="mt-0.5 font-mono text-2xl font-semibold tabular-nums text-slate-900">
                    {syncedRegionsCount}/{allowedRegionsCount}
                  </p>
                  <p className="mt-0.5 text-xs text-slate-500">
                    Templates synced
                  </p>
                </div>
              </section>

              <LaunchForm
                maxInstances={status?.maxInstancesPerLaunch ?? 20}
                selectedRegion={selectedRegion}
                regions={regions}
                templates={regionTemplates}
                selectedTemplateId={selectedTemplateId}
                loadingTemplates={loadingTemplates}
                isAddingTemplate={isAddingTemplate}
                isSyncingAll={isSyncingAll}
                onSelectRegion={handleSelectRegion}
                onSelectTemplate={setSelectedTemplateId}
                onRefreshTemplates={handleRefreshTemplates}
                onAddTemplate={handleAddTemplate}
                onDeleteTemplate={handleDeleteTemplate}
                onCopyTemplateToAllRegions={(tplId, srcReg) =>
                  handleSyncAllAllowed(tplId, srcReg)
                }
                onOpenRegionsView={() => setSection('regions')}
                isLaunching={isLaunching}
                onLaunch={handleLaunch}
              />

              <InstanceTable
                instances={instances}
                selectedRegion={selectedRegion}
                regionScope={regionScope}
                onRegionScopeChange={setRegionScope}
                nowMs={nowMs}
                loading={loading}
                connectPrefs={connectPrefs}
                busyId={busyId}
                isTerminatingAll={isTerminatingAll}
                onExtend={handleExtend}
                onTerminate={handleTerminate}
                onTerminateAll={handleTerminateAll}
              />

              {jobs.length > 0 && (
                <section
                  aria-label="Recent server actions"
                  className="bg-white border border-slate-200 rounded-xl overflow-hidden"
                >
                  <div className="px-4 sm:px-5 py-3 border-b border-slate-200 flex items-center justify-between gap-2">
                    <h2 className="text-sm font-semibold text-slate-900">
                      Recent Server Actions
                    </h2>
                    <span className="text-xs text-slate-500">
                      Runs on server even if tab closes
                    </span>
                  </div>
                  <ul className="divide-y divide-slate-100 text-xs">
                    {jobs.slice(0, 4).map((job) => (
                      <li
                        key={job.id}
                        className="px-4 sm:px-5 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-1"
                      >
                        <div className="min-w-0">
                          <span className="font-medium text-slate-900">
                            {job.summary}
                          </span>
                          {job.detail && (
                            <span className="text-slate-500">
                              {' '}
                              <span aria-hidden="true">·</span> {job.detail}
                            </span>
                          )}
                        </div>
                        <span
                          className={`font-semibold whitespace-nowrap shrink-0 ${
                            job.status === 'completed'
                              ? 'text-emerald-700'
                              : job.status === 'failed'
                                ? 'text-red-700'
                                : 'text-amber-700'
                          }`}
                        >
                          {job.status === 'completed'
                            ? 'Completed'
                            : job.status === 'failed'
                              ? 'Failed'
                              : 'Running'}
                        </span>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
            </>
          )}

          {section === 'regions' && (
            <RegionsView
              regions={regions}
              selectedRegion={selectedRegion}
              sourceRegion={status?.sourceRegion ?? 'ap-south-1'}
              templates={regionTemplates}
              selectedTemplateId={selectedTemplateId}
              loadingTemplates={loadingTemplates}
              isSyncingAll={isSyncingAll}
              syncingRegionCode={syncingRegionCode}
              isRefreshingRegions={isRefreshingRegions}
              onSelectRegion={handleSelectRegion}
              onSelectTemplate={setSelectedTemplateId}
              onRefreshTemplates={handleRefreshTemplates}
              onRefreshRegions={handleRefreshRegions}
              onSyncAllAllowed={handleSyncAllAllowed}
              onSyncSingleRegion={handleSyncSingleRegion}
              onSelectRegionAndOpenFleet={(code) => {
                handleSelectRegion(code);
                setSection('fleet');
              }}
            />
          )}

          {section === 'connect' && (
            <ConnectSettingsView prefs={connectPrefs} onChange={updateConnectPrefs} />
          )}
        </main>
      </div>
    </div>
  );
}

export default function App() {
  return (
    <ClerkGate>
      {(bridge) => <SpotPulseConsole bridge={bridge} />}
    </ClerkGate>
  );
}
