import React, { useMemo, useState } from 'react';
import {
  Check,
  Clock,
  Copy,
  Power,
  Search,
  Terminal,
  Trash2,
} from 'lucide-react';
import type { ConnectPreferences, SpotInstanceRecord } from '../types/spot';
import { copyToClipboard } from '../utils/clipboard';
import {
  filterInstances,
  formatConnectString,
  formatCountdown,
  getRegionMetadata,
  isActiveState,
  type StatusFilter,
} from '../utils/spotFleet';

interface InstanceTableProps {
  instances: SpotInstanceRecord[];
  selectedRegion: string;
  regionScope: 'all' | 'selected';
  onRegionScopeChange: (scope: 'all' | 'selected') => void;
  nowMs: number;
  loading: boolean;
  connectPrefs: ConnectPreferences;
  busyId: string | null;
  isTerminatingAll: boolean;
  onExtend: (instanceId: string, region: string, addMinutes: number) => Promise<void>;
  onTerminate: (instanceId: string, region: string) => Promise<void>;
  onTerminateAll: (regionFilter: string) => Promise<void>;
}

const FILTER_TABS: { id: StatusFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'active', label: 'Active' },
  { id: 'running', label: 'Running' },
  { id: 'pending', label: 'Pending' },
  { id: 'terminated', label: 'Terminated' },
];

function stateTextClass(state: SpotInstanceRecord['state']): string {
  switch (state) {
    case 'running':
      return 'text-emerald-700';
    case 'pending':
      return 'text-amber-700';
    case 'shutting-down':
    case 'stopping':
      return 'text-orange-700';
    default:
      return 'text-slate-500';
  }
}

function stateDisplayLabel(state: SpotInstanceRecord['state']): string {
  switch (state) {
    case 'running':
      return 'Running';
    case 'pending':
      return 'Pending';
    case 'shutting-down':
      return 'Shutting down';
    case 'terminated':
      return 'Terminated';
    case 'stopping':
      return 'Stopping';
    case 'stopped':
      return 'Stopped';
  }
}

export function InstanceTable({
  instances,
  selectedRegion,
  regionScope,
  onRegionScopeChange,
  nowMs,
  loading,
  connectPrefs,
  busyId,
  isTerminatingAll,
  onExtend,
  onTerminate,
  onTerminateAll,
}: InstanceTableProps) {
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [query, setQuery] = useState('');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [copiedAllCount, setCopiedAllCount] = useState<number | null>(null);
  const [confirmTerminateId, setConfirmTerminateId] = useState<string | null>(null);
  const [confirmTerminateAll, setConfirmTerminateAll] = useState(false);

  const effectiveRegionFilter = regionScope === 'all' ? 'all' : selectedRegion;
  const selectedRegionName = getRegionMetadata(selectedRegion).displayName;

  const filtered = useMemo(
    () => filterInstances(instances, statusFilter, query, effectiveRegionFilter),
    [instances, statusFilter, query, effectiveRegionFilter]
  );

  const scopedActiveInstances = useMemo(
    () =>
      instances.filter(
        (i) =>
          isActiveState(i.state) &&
          (effectiveRegionFilter === 'all' || i.region === effectiveRegionFilter)
      ),
    [instances, effectiveRegionFilter]
  );

  const copyableIps = useMemo(
    () =>
      filtered
        .filter((i) => i.publicIp && isActiveState(i.state))
        .map((i) => formatConnectString(i.publicIp!, connectPrefs)),
    [filtered, connectPrefs]
  );

  const handleCopySingle = async (key: string, value: string) => {
    const ok = await copyToClipboard(value);
    if (ok) {
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 1800);
    }
  };

  const handleCopyAll = async () => {
    if (copyableIps.length === 0) return;
    const ok = await copyToClipboard(copyableIps.join('\n'));
    if (ok) {
      setCopiedAllCount(copyableIps.length);
      window.setTimeout(() => setCopiedAllCount(null), 2000);
    }
  };

  const hasCustomConnectFormat = connectPrefs.mode !== 'ip';

  return (
    <section
      aria-labelledby="instances-heading"
      className="bg-white border border-slate-200 rounded-xl overflow-hidden"
    >
      {/* Header & Toolbar */}
      <div className="p-4 sm:p-5 border-b border-slate-200 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h2 id="instances-heading" className="text-base font-semibold text-slate-900">
              Instances &amp; Public IPs
            </h2>
            <p className="text-sm text-slate-500 mt-0.5 tabular-nums">
              {scopedActiveInstances.length} active{' '}
              {regionScope === 'all' ? 'globally' : `in ${selectedRegionName}`}{' '}
              <span aria-hidden="true">·</span> {instances.length} total tracked
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Region scope toggle */}
            <div
              className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg"
              role="group"
              aria-label="Region scope"
            >
              <button
                type="button"
                onClick={() => onRegionScopeChange('all')}
                className={`h-8 px-2.5 rounded-md text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer ${
                  regionScope === 'all'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                All Regions
              </button>
              <button
                type="button"
                onClick={() => onRegionScopeChange('selected')}
                className={`h-8 px-2.5 rounded-md text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer ${
                  regionScope === 'selected'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {selectedRegionName} Only
              </button>
            </div>

            <button
              type="button"
              onClick={handleCopyAll}
              disabled={copyableIps.length === 0}
              className="h-10 px-3.5 inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white text-xs font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-45 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              {copiedAllCount !== null ? (
                <>
                  <Check className="w-3.5 h-3.5 text-emerald-700" />
                  <span>
                    Copied {copiedAllCount}{' '}
                    {copiedAllCount === 1 ? 'IP' : 'IPs'}
                  </span>
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5 text-slate-600" />
                  <span>
                    Copy All {hasCustomConnectFormat ? 'Commands' : 'IPs'} (
                    {copyableIps.length})
                  </span>
                </>
              )}
            </button>

            {scopedActiveInstances.length > 0 && !confirmTerminateAll && (
              <button
                type="button"
                onClick={() => setConfirmTerminateAll(true)}
                className="h-10 px-3.5 inline-flex items-center gap-1.5 rounded-lg border border-red-200 bg-white text-xs font-medium text-red-700 hover:bg-red-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Power className="w-3.5 h-3.5" />
                <span>
                  {regionScope === 'all' ? 'Terminate All' : `Terminate ${selectedRegionName}`}
                </span>
              </button>
            )}

            {confirmTerminateAll && (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={isTerminatingAll}
                  onClick={async () => {
                    await onTerminateAll(effectiveRegionFilter);
                    setConfirmTerminateAll(false);
                  }}
                  className="h-10 px-3.5 rounded-lg bg-red-700 text-xs font-semibold text-white hover:bg-red-800 disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {isTerminatingAll ? 'Terminating...' : 'Confirm Terminate All'}
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmTerminateAll(false)}
                  className="h-10 px-3 rounded-lg border border-slate-300 bg-white text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  Cancel
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Filter tabs + search */}
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div
            className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg overflow-x-auto"
            role="tablist"
            aria-label="Filter instances by status"
          >
            {FILTER_TABS.map((tab) => {
              const isSelected = statusFilter === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  onClick={() => setStatusFilter(tab.id)}
                  className={`h-8 px-3 rounded-md text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    isSelected
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>

          <div className="relative w-full md:w-72">
            <Search className="w-4 h-4 text-slate-400 pointer-events-none absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="search"
              aria-label="Search instances by IP, region, ID, or label"
              placeholder="Search IP, region, ID, or label..."
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              className="h-10 w-full rounded-lg border border-slate-300 bg-white pl-9 pr-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-sky-700 focus:outline-none focus:ring-2 focus:ring-sky-700/15"
            />
          </div>
        </div>
      </div>

      {/* Loading skeleton */}
      {loading && instances.length === 0 ? (
        <div className="divide-y divide-slate-100" aria-busy="true" aria-label="Loading instances">
          {[0, 1, 2].map((row) => (
            <div key={row} className="px-6 py-4 flex items-center justify-between gap-4">
              <div className="h-4 w-44 rounded bg-slate-100 animate-pulse" />
              <div className="h-4 w-32 rounded bg-slate-100 animate-pulse" />
              <div className="h-4 w-20 rounded bg-slate-100 animate-pulse" />
              <div className="h-8 w-24 rounded bg-slate-100 animate-pulse" />
            </div>
          ))}
        </div>
      ) : filtered.length === 0 ? (
        <div className="px-6 py-12 text-center space-y-2">
          <p className="text-sm font-medium text-slate-800">
            {instances.length === 0
              ? 'No Spot instances launched yet'
              : 'No instances match your current filter'}
          </p>
          <p className="text-sm text-slate-500 max-w-md mx-auto">
            {instances.length === 0
              ? 'Select any allowed AWS region above, set your instance count and timer, and launch your first Spot batch.'
              : 'Try switching to All Regions, selecting All statuses, or clearing your search.'}
          </p>
          {instances.length > 0 && (
            <div className="pt-2">
              <button
                type="button"
                onClick={() => {
                  setStatusFilter('all');
                  setQuery('');
                  onRegionScopeChange('all');
                }}
                className="h-9 px-4 rounded-lg border border-slate-300 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                Show all instances
              </button>
            </div>
          )}
        </div>
      ) : (
        <>
          {/* Desktop table */}
          <div className="hidden md:block overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                  <th className="py-3 pl-5 pr-3">Instance</th>
                  <th className="py-3 px-3">Region / Zone</th>
                  <th className="py-3 px-3">State</th>
                  <th className="py-3 px-3">Public IP &amp; Connect</th>
                  <th className="py-3 px-3">Auto-Terminate</th>
                  <th className="py-3 pl-3 pr-5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {filtered.map((inst) => {
                  const active = isActiveState(inst.state);
                  const countdown = formatCountdown(inst.autoTerminateAt, nowMs);
                  const isBusy = busyId === inst.instanceId;
                  const connectText = inst.publicIp
                    ? formatConnectString(inst.publicIp, connectPrefs)
                    : null;
                  const ipCopied = copiedKey === `ip-${inst.instanceId}`;
                  const cmdCopied = copiedKey === `cmd-${inst.instanceId}`;
                  const regionLabel = getRegionMetadata(inst.region).displayName;

                  return (
                    <tr
                      key={`${inst.region}-${inst.instanceId}`}
                      data-testid={`instance-row-${inst.instanceId}`}
                      className="hover:bg-slate-50/70 transition-colors"
                    >
                      <td className="py-3.5 pl-5 pr-3 align-middle">
                        <div className="font-mono text-xs font-medium text-slate-900">
                          {inst.instanceId}
                        </div>
                        <div className="text-xs text-slate-500 mt-0.5">
                          {inst.label} <span aria-hidden="true">·</span> {inst.instanceType}
                        </div>
                      </td>

                      <td className="py-3.5 px-3 align-middle whitespace-nowrap">
                        <div className="text-xs font-medium text-slate-900">
                          {regionLabel}
                        </div>
                        <div className="font-mono text-xs text-slate-500 mt-0.5">
                          {inst.availabilityZone}
                        </div>
                      </td>

                      <td className="py-3.5 px-3 align-middle whitespace-nowrap">
                        <span className={`text-xs font-semibold ${stateTextClass(inst.state)}`}>
                          {stateDisplayLabel(inst.state)}
                        </span>
                      </td>

                      <td className="py-3.5 px-3 align-middle">
                        {inst.publicIp ? (
                          <div className="flex items-center gap-2">
                            <span className="font-mono text-sm font-semibold tabular-nums text-slate-900">
                              {inst.publicIp}
                            </span>
                            <button
                              type="button"
                              onClick={() =>
                                handleCopySingle(`ip-${inst.instanceId}`, inst.publicIp!)
                              }
                              aria-label={`Copy IP ${inst.publicIp} for ${inst.instanceId}`}
                              className={`h-8 px-2.5 inline-flex items-center gap-1.5 rounded-md border text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                                ipCopied
                                  ? 'border-emerald-300 bg-emerald-50 text-emerald-800'
                                  : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-100'
                              }`}
                            >
                              {ipCopied ? (
                                <>
                                  <Check className="w-3.5 h-3.5" />
                                  <span>Copied</span>
                                </>
                              ) : (
                                <>
                                  <Copy className="w-3.5 h-3.5" />
                                  <span>Copy IP</span>
                                </>
                              )}
                            </button>

                            {hasCustomConnectFormat && connectText && (
                              <button
                                type="button"
                                onClick={() =>
                                  handleCopySingle(`cmd-${inst.instanceId}`, connectText)
                                }
                                title={connectText}
                                aria-label={`Copy ${connectText}`}
                                className={`h-8 px-2.5 inline-flex items-center gap-1.5 rounded-md border text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                                  cmdCopied
                                    ? 'border-emerald-300 bg-emerald-50 text-emerald-800'
                                    : 'border-sky-200 bg-sky-50/60 text-sky-800 hover:bg-sky-100/70'
                                }`}
                              >
                                {cmdCopied ? (
                                  <>
                                    <Check className="w-3.5 h-3.5" />
                                    <span>Copied</span>
                                  </>
                                ) : (
                                  <>
                                    <Terminal className="w-3.5 h-3.5" />
                                    <span>
                                      {connectPrefs.mode === 'ssh'
                                        ? 'Copy SSH'
                                        : connectPrefs.mode === 'rdp'
                                          ? 'Copy RDP'
                                          : 'Copy Host:Port'}
                                    </span>
                                  </>
                                )}
                              </button>
                            )}
                          </div>
                        ) : (
                          <span className="text-xs text-slate-400 font-mono">
                            {inst.state === 'pending'
                              ? 'Assigning IP...'
                              : 'Released'}
                          </span>
                        )}
                      </td>

                      <td className="py-3.5 px-3 align-middle whitespace-nowrap">
                        {active ? (
                          <div className="flex items-center gap-2">
                            <span
                              className={`font-mono text-xs font-semibold tabular-nums ${
                                countdown.isUrgent ? 'text-amber-700' : 'text-slate-900'
                              }`}
                            >
                              {countdown.text}
                            </span>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => onExtend(inst.instanceId, inst.region, 15)}
                              aria-label={`Extend timer for ${inst.instanceId} by 15 minutes`}
                              className="h-7 px-2 rounded border border-slate-200 bg-white text-xs font-mono text-slate-700 hover:bg-slate-100 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
                            >
                              +15m
                            </button>
                          </div>
                        ) : (
                          <span className="text-xs text-slate-400">—</span>
                        )}
                      </td>

                      <td className="py-3.5 pl-3 pr-5 align-middle text-right whitespace-nowrap">
                        {active ? (
                          confirmTerminateId === inst.instanceId ? (
                            <div className="inline-flex items-center gap-1.5">
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={async () => {
                                  await onTerminate(inst.instanceId, inst.region);
                                  setConfirmTerminateId(null);
                                }}
                                aria-label={`Confirm terminate ${inst.instanceId}`}
                                className="h-8 px-2.5 rounded-md bg-red-700 text-xs font-medium text-white hover:bg-red-800 disabled:opacity-50 cursor-pointer"
                              >
                                {isBusy ? 'Stopping...' : 'Confirm'}
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmTerminateId(null)}
                                className="h-8 px-2 rounded-md border border-slate-300 text-xs text-slate-700 hover:bg-slate-50 cursor-pointer"
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setConfirmTerminateId(inst.instanceId)}
                              aria-label={`Terminate ${inst.instanceId}`}
                              className="h-8 px-2.5 inline-flex items-center gap-1 rounded-md text-xs font-medium text-red-700 hover:bg-red-50 transition-colors cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                              <span>Terminate</span>
                            </button>
                          )
                        ) : (
                          <span className="text-xs text-slate-400">Ended</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Mobile touch-friendly list */}
          <div className="md:hidden divide-y divide-slate-200">
            {filtered.map((inst) => {
              const active = isActiveState(inst.state);
              const countdown = formatCountdown(inst.autoTerminateAt, nowMs);
              const isBusy = busyId === inst.instanceId;
              const connectText = inst.publicIp
                ? formatConnectString(inst.publicIp, connectPrefs)
                : null;
              const ipCopied = copiedKey === `m-ip-${inst.instanceId}`;
              const cmdCopied = copiedKey === `m-cmd-${inst.instanceId}`;
              const regionLabel = getRegionMetadata(inst.region).displayName;

              return (
                <div key={`${inst.region}-${inst.instanceId}`} className="p-4 space-y-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="font-mono text-xs font-semibold text-slate-900 truncate">
                        {inst.instanceId}
                      </p>
                      <p className="text-xs text-slate-500 mt-0.5">
                        {regionLabel} ({inst.availabilityZone}) <span aria-hidden="true">·</span>{' '}
                        {inst.label}
                      </p>
                    </div>
                    <span
                      className={`text-xs font-semibold shrink-0 ${stateTextClass(inst.state)}`}
                    >
                      {stateDisplayLabel(inst.state)}
                    </span>
                  </div>

                  <div className="flex items-center justify-between gap-2 bg-slate-50 rounded-lg px-3 py-2.5 border border-slate-200/80">
                    <span className="font-mono text-sm font-semibold tabular-nums text-slate-900 truncate">
                      {inst.publicIp ??
                        (inst.state === 'pending' ? 'Assigning IP...' : 'IP Released')}
                    </span>
                    {inst.publicIp && (
                      <button
                        type="button"
                        onClick={() =>
                          handleCopySingle(`m-ip-${inst.instanceId}`, inst.publicIp!)
                        }
                        aria-label={`Copy IP ${inst.publicIp}`}
                        className={`h-11 px-4 inline-flex items-center gap-1.5 rounded-lg text-xs font-semibold whitespace-nowrap shrink-0 cursor-pointer ${
                          ipCopied
                            ? 'bg-emerald-700 text-white'
                            : 'bg-sky-700 text-white hover:bg-sky-800'
                        }`}
                      >
                        {ipCopied ? (
                          <>
                            <Check className="w-4 h-4" />
                            <span>Copied</span>
                          </>
                        ) : (
                          <>
                            <Copy className="w-4 h-4" />
                            <span>Copy IP</span>
                          </>
                        )}
                      </button>
                    )}
                  </div>

                  {inst.publicIp && hasCustomConnectFormat && connectText && (
                    <button
                      type="button"
                      onClick={() =>
                        handleCopySingle(`m-cmd-${inst.instanceId}`, connectText)
                      }
                      className="h-11 w-full px-3 inline-flex items-center justify-between gap-2 rounded-lg border border-slate-200 bg-white text-xs font-mono text-slate-700 hover:bg-slate-50 cursor-pointer"
                    >
                      <span className="truncate">{connectText}</span>
                      <span className="font-sans font-semibold text-sky-700 shrink-0">
                        {cmdCopied ? 'Copied' : 'Copy'}
                      </span>
                    </button>
                  )}

                  {active && (
                    <div className="flex items-center justify-between gap-2 pt-1">
                      <div className="flex items-center gap-2">
                        <Clock className="w-4 h-4 text-slate-400" />
                        <span
                          className={`font-mono text-sm font-semibold tabular-nums ${
                            countdown.isUrgent ? 'text-amber-700' : 'text-slate-900'
                          }`}
                        >
                          {countdown.text}
                        </span>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => onExtend(inst.instanceId, inst.region, 15)}
                          className="h-9 px-3 rounded-md border border-slate-300 text-xs font-mono text-slate-700 hover:bg-slate-50 cursor-pointer"
                        >
                          +15m
                        </button>
                      </div>

                      {confirmTerminateId === inst.instanceId ? (
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={async () => {
                              await onTerminate(inst.instanceId, inst.region);
                              setConfirmTerminateId(null);
                            }}
                            className="h-9 px-3 rounded-md bg-red-700 text-xs font-semibold text-white cursor-pointer"
                          >
                            Confirm
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmTerminateId(null)}
                            className="h-9 px-2.5 rounded-md border border-slate-300 text-xs text-slate-700 cursor-pointer"
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmTerminateId(inst.instanceId)}
                          className="h-9 px-3 rounded-md text-xs font-medium text-red-700 hover:bg-red-50 cursor-pointer"
                        >
                          Terminate
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}
    </section>
  );
}
