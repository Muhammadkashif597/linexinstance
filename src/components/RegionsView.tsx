import React, { useMemo, useState } from 'react';
import {
  ArrowRight,
  Check,
  ChevronDown,
  Copy,
  Globe,
  Layers,
  RefreshCw,
  Search,
} from 'lucide-react';
import type { AwsRegionInfo, LaunchTemplateItem } from '../types/spot';

interface RegionsViewProps {
  regions: AwsRegionInfo[];
  selectedRegion: string;
  sourceRegion: string;
  templates: LaunchTemplateItem[];
  selectedTemplateId: string;
  loadingTemplates: boolean;
  isSyncingAll: boolean;
  syncingRegionCode: string | null;
  isRefreshingRegions: boolean;
  onSelectRegion: (regionCode: string) => void;
  onSelectTemplate: (templateId: string) => void;
  onRefreshTemplates: (regionCode: string) => Promise<void>;
  onRefreshRegions: () => Promise<void>;
  onSyncAllAllowed: (sourceTemplateId?: string, sourceRegion?: string) => Promise<void>;
  onSyncSingleRegion: (
    regionCode: string,
    sourceTemplateId?: string,
    sourceRegion?: string
  ) => Promise<void>;
  onSelectRegionAndOpenFleet: (regionCode: string) => void;
}

type RegionFilterTab = 'all' | 'allowed' | 'synced' | 'disabled';

function syncStatusLabel(state: AwsRegionInfo['templateSyncState']): string {
  switch (state) {
    case 'source':
      return 'Source Template';
    case 'synced':
      return 'Synced';
    case 'syncing':
      return 'Syncing...';
    case 'error':
      return 'Sync failed';
    default:
      return 'Not synced';
  }
}

function syncStatusClass(state: AwsRegionInfo['templateSyncState']): string {
  switch (state) {
    case 'source':
      return 'text-sky-800';
    case 'synced':
      return 'text-emerald-700';
    case 'syncing':
      return 'text-amber-700';
    case 'error':
      return 'text-red-700';
    default:
      return 'text-slate-500';
  }
}

export function RegionsView({
  regions,
  selectedRegion,
  sourceRegion,
  templates,
  selectedTemplateId,
  loadingTemplates,
  isSyncingAll,
  syncingRegionCode,
  isRefreshingRegions,
  onSelectRegion,
  onSelectTemplate,
  onRefreshTemplates,
  onRefreshRegions,
  onSyncAllAllowed,
  onSyncSingleRegion,
  onSelectRegionAndOpenFleet,
}: RegionsViewProps) {
  const [filterTab, setFilterTab] = useState<RegionFilterTab>('all');
  const [query, setQuery] = useState('');

  const allowedRegions = useMemo(
    () => regions.filter((r) => r.allowed),
    [regions]
  );

  const allowedCount = allowedRegions.length;

  const syncedCount = useMemo(
    () =>
      regions.filter(
        (r) =>
          r.allowed &&
          (r.templateSyncState === 'source' || r.templateSyncState === 'synced')
      ).length,
    [regions]
  );

  const activeSourceRegion = selectedRegion || sourceRegion;

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return regions.filter((r) => {
      if (filterTab === 'allowed' && !r.allowed) return false;
      if (
        filterTab === 'synced' &&
        r.templateSyncState !== 'synced' &&
        r.templateSyncState !== 'source'
      ) {
        return false;
      }
      if (filterTab === 'disabled' && r.allowed) return false;
      if (!q) return true;
      return (
        r.regionCode.toLowerCase().includes(q) ||
        r.displayName.toLowerCase().includes(q) ||
        r.geoGroup.toLowerCase().includes(q)
      );
    });
  }, [regions, filterTab, query]);

  return (
    <div className="space-y-5">
      {/* Top Action Panel: Select Source Region + Template & One-Click Copy to All Regions */}
      <section className="bg-white border border-slate-200 rounded-xl p-5 sm:p-6 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-start lg:justify-between gap-4">
          <div className="space-y-1">
            <h2 className="text-base font-semibold text-slate-900">
              Auto-Detected AWS Regions &amp; One-Click Template Replication
            </h2>
            <p className="text-sm text-slate-600 max-w-2xl">
              Choose any source region and detected or custom Launch Template below, then copy it (with matching regional AMI and public IP settings) to every allowed AWS region in one click.
            </p>
            <p className="text-xs text-slate-500 tabular-nums pt-0.5">
              {allowedCount} allowed regions detected <span aria-hidden="true">·</span>{' '}
              {syncedCount} synced <span aria-hidden="true">·</span>{' '}
              {regions.length - allowedCount} not opted-in
            </p>
          </div>

          <button
            type="button"
            onClick={() => void onRefreshRegions()}
            disabled={isRefreshingRegions}
            className="h-10 px-3.5 inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 whitespace-nowrap shrink-0 self-start cursor-pointer"
          >
            <RefreshCw
              className={`w-3.5 h-3.5 ${isRefreshingRegions ? 'animate-spin' : ''}`}
            />
            <span>Detect Regions</span>
          </button>
        </div>

        {/* Source Region + Source Template Dropdowns + One-Click Copy Button */}
        <div className="pt-3 border-t border-slate-100 grid grid-cols-1 lg:grid-cols-12 gap-3 items-end">
          <div className="lg:col-span-4 space-y-1.5">
            <label
              htmlFor="regions-source-region-select"
              className="text-xs font-medium text-slate-700 inline-flex items-center gap-1.5"
            >
              <Globe className="w-3.5 h-3.5 text-slate-500" />
              <span>Source AWS Region</span>
            </label>
            <div className="relative">
              <select
                id="regions-source-region-select"
                value={activeSourceRegion}
                onChange={(e) => onSelectRegion(e.target.value)}
                className="h-10 w-full appearance-none rounded-lg border border-slate-300 bg-white pl-3 pr-9 text-sm text-slate-900 focus:border-sky-700 focus:outline-none focus:ring-2 focus:ring-sky-700/15 cursor-pointer"
              >
                {allowedRegions.map((r) => (
                  <option key={r.regionCode} value={r.regionCode}>
                    {r.displayName} ({r.regionCode})
                  </option>
                ))}
              </select>
              <ChevronDown className="w-4 h-4 text-slate-500 pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2" />
            </div>
          </div>

          <div className="lg:col-span-5 space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="regions-source-template-select"
                className="text-xs font-medium text-slate-700 inline-flex items-center gap-1.5"
              >
                <Layers className="w-3.5 h-3.5 text-slate-500" />
                <span>
                  Template to Copy{' '}
                  {loadingTemplates ? '(detecting...)' : `(${templates.length})`}
                </span>
              </label>
              <button
                type="button"
                onClick={() => void onRefreshTemplates(activeSourceRegion)}
                disabled={loadingTemplates}
                className="text-xs font-medium text-slate-600 hover:text-slate-900 inline-flex items-center gap-1 disabled:opacity-50 cursor-pointer"
              >
                <RefreshCw
                  className={`w-3 h-3 ${loadingTemplates ? 'animate-spin' : ''}`}
                />
                <span>Detect</span>
              </button>
            </div>
            <div className="relative">
              <select
                id="regions-source-template-select"
                value={selectedTemplateId}
                disabled={loadingTemplates || templates.length === 0}
                onChange={(e) => onSelectTemplate(e.target.value)}
                className="h-10 w-full appearance-none rounded-lg border border-slate-300 bg-white pl-3 pr-9 text-sm text-slate-900 disabled:bg-slate-50 disabled:text-slate-500 focus:border-sky-700 focus:outline-none focus:ring-2 focus:ring-sky-700/15 cursor-pointer"
              >
                {templates.length === 0 ? (
                  <option value="">
                    No templates detected in {activeSourceRegion}
                  </option>
                ) : (
                  templates.map((tpl) => (
                    <option key={tpl.templateId} value={tpl.templateId}>
                      {tpl.label} — {tpl.templateId}
                    </option>
                  ))
                )}
              </select>
              <ChevronDown className="w-4 h-4 text-slate-500 pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2" />
            </div>
          </div>

          <div className="lg:col-span-3">
            <button
              type="button"
              onClick={() =>
                void onSyncAllAllowed(
                  selectedTemplateId || undefined,
                  activeSourceRegion
                )
              }
              disabled={isSyncingAll || allowedCount === 0}
              className="h-10 w-full px-4 inline-flex items-center justify-center gap-2 rounded-lg bg-sky-700 text-xs font-semibold text-white hover:bg-sky-800 disabled:opacity-60 whitespace-nowrap cursor-pointer"
            >
              <Copy className="w-3.5 h-3.5" />
              <span>
                {isSyncingAll
                  ? 'Copying to All...'
                  : `Copy to All Allowed (${allowedCount})`}
              </span>
            </button>
          </div>
        </div>
      </section>

      {/* Regions Table */}
      <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="p-4 sm:p-5 border-b border-slate-200 flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div
            className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg overflow-x-auto"
            role="tablist"
            aria-label="Filter AWS regions"
          >
            {(
              [
                { id: 'all', label: `All (${regions.length})` },
                { id: 'allowed', label: `Allowed (${allowedCount})` },
                { id: 'synced', label: `Synced (${syncedCount})` },
                {
                  id: 'disabled',
                  label: `Not Enabled (${regions.length - allowedCount})`,
                },
              ] as { id: RegionFilterTab; label: string }[]
            ).map((tab) => {
              const selected = filterTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() => setFilterTab(tab.id)}
                  className={`h-8 px-3 rounded-md text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    selected
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>

          <div className="relative w-full md:w-64">
            <Search className="w-4 h-4 text-slate-400 pointer-events-none absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="search"
              aria-label="Search AWS regions"
              placeholder="Search region or city..."
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              className="h-10 w-full rounded-lg border border-slate-300 bg-white pl-9 pr-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-sky-700 focus:outline-none focus:ring-2 focus:ring-sky-700/15"
            />
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                <th className="py-3 pl-5 pr-3">Region</th>
                <th className="py-3 px-3">Account Access</th>
                <th className="py-3 px-3">Launch Templates</th>
                <th className="py-3 px-3">Active Spots</th>
                <th className="py-3 pl-3 pr-5 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-sm">
              {filtered.map((region) => {
                const isSelected = region.regionCode === selectedRegion;
                const isSyncingThis = syncingRegionCode === region.regionCode;
                const isReady =
                  region.templateSyncState === 'source' ||
                  region.templateSyncState === 'synced';
                const detectedCount = region.detectedTemplateCount ?? 0;

                return (
                  <tr
                    key={region.regionCode}
                    className={`${
                      isSelected ? 'bg-sky-50/40' : 'hover:bg-slate-50/70'
                    } transition-colors`}
                  >
                    <td className="py-3.5 pl-5 pr-3 align-middle">
                      <div className="flex items-center gap-2">
                        <Globe className="w-4 h-4 text-slate-400 shrink-0" />
                        <div>
                          <div className="font-medium text-slate-900">
                            {region.displayName}
                            {isSelected && (
                              <span className="ml-2 text-xs font-semibold text-sky-800">
                                Selected
                              </span>
                            )}
                          </div>
                          <div className="font-mono text-xs text-slate-500">
                            {region.regionCode} <span aria-hidden="true">·</span>{' '}
                            {region.geoGroup}
                          </div>
                        </div>
                      </div>
                    </td>

                    <td className="py-3.5 px-3 align-middle whitespace-nowrap">
                      <span
                        className={`text-xs font-semibold ${
                          region.allowed ? 'text-emerald-700' : 'text-slate-400'
                        }`}
                      >
                        {region.allowed ? 'Allowed' : 'Not opted-in'}
                      </span>
                    </td>

                    <td className="py-3.5 px-3 align-middle">
                      <div className="flex items-center gap-2">
                        <span
                          className={`text-xs font-semibold ${syncStatusClass(
                            region.templateSyncState
                          )}`}
                        >
                          {syncStatusLabel(region.templateSyncState)}
                        </span>
                        {detectedCount > 0 && (
                          <span className="text-xs text-slate-500 tabular-nums">
                            <span aria-hidden="true">·</span> {detectedCount}{' '}
                            {detectedCount === 1 ? 'template' : 'templates'}
                          </span>
                        )}
                      </div>
                      {region.templateId ? (
                        <div className="font-mono text-xs text-slate-500 mt-0.5">
                          {region.templateId}
                        </div>
                      ) : region.syncError ? (
                        <div className="text-xs text-red-700 mt-0.5 max-w-xs truncate">
                          {region.syncError}
                        </div>
                      ) : (
                        <div className="text-xs text-slate-400 mt-0.5">
                          {region.allowed
                            ? 'Ready to replicate'
                            : 'Enable in AWS Account'}
                        </div>
                      )}
                    </td>

                    <td className="py-3.5 px-3 align-middle font-mono text-xs font-semibold tabular-nums text-slate-800">
                      {region.activeInstanceCount}
                    </td>

                    <td className="py-3.5 pl-3 pr-5 align-middle text-right whitespace-nowrap">
                      {region.allowed ? (
                        <div className="inline-flex items-center gap-2">
                          {region.regionCode !== activeSourceRegion && (
                            <button
                              type="button"
                              disabled={isSyncingThis || isSyncingAll}
                              onClick={() =>
                                void onSyncSingleRegion(
                                  region.regionCode,
                                  selectedTemplateId || undefined,
                                  activeSourceRegion
                                )
                              }
                              aria-label={`Sync template to ${region.displayName} (${region.regionCode})`}
                              className="h-8 px-2.5 inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
                            >
                              {isReady ? (
                                <>
                                  <Check className="w-3.5 h-3.5 text-emerald-700" />
                                  <span>{isSyncingThis ? 'Syncing...' : 'Re-sync'}</span>
                                </>
                              ) : (
                                <>
                                  <Copy className="w-3.5 h-3.5" />
                                  <span>{isSyncingThis ? 'Syncing...' : 'Copy Here'}</span>
                                </>
                              )}
                            </button>
                          )}

                          <button
                            type="button"
                            onClick={() => onSelectRegionAndOpenFleet(region.regionCode)}
                            aria-label={`Select ${region.displayName} (${region.regionCode}) to launch instances`}
                            className="h-8 px-3 inline-flex items-center gap-1.5 rounded-md bg-slate-900 text-xs font-medium text-white hover:bg-slate-800 whitespace-nowrap shrink-0 cursor-pointer"
                          >
                            <span>Launch Here</span>
                            <ArrowRight className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      ) : (
                        <span className="text-xs text-slate-400">
                          Disabled in AWS
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
