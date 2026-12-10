import React, { useMemo, useState } from 'react';
import {
  ChevronDown,
  Copy,
  Globe,
  Layers,
  Minus,
  Play,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import type { AwsRegionInfo, LaunchTemplateItem } from '../types/spot';
import {
  formatIstClock,
  getRegionMetadata,
  validateCustomTemplateInput,
  validateLaunchInput,
} from '../utils/spotFleet';

interface LaunchFormProps {
  maxInstances: number;
  selectedRegion: string;
  regions: AwsRegionInfo[];
  templates: LaunchTemplateItem[];
  selectedTemplateId: string;
  loadingTemplates: boolean;
  isAddingTemplate: boolean;
  isSyncingAll: boolean;
  onSelectRegion: (regionCode: string) => void;
  onSelectTemplate: (templateId: string) => void;
  onRefreshTemplates: (regionCode: string) => Promise<void>;
  onAddTemplate: (payload: {
    templateId: string;
    region: string;
    label: string;
  }) => Promise<boolean>;
  onDeleteTemplate: (templateId: string, region: string) => Promise<void>;
  onCopyTemplateToAllRegions: (
    templateId: string,
    sourceRegion: string
  ) => Promise<void>;
  onOpenRegionsView: () => void;
  isLaunching: boolean;
  onLaunch: (payload: {
    region: string;
    count: number;
    durationMinutes: number;
    label: string;
    templateId?: string;
    templateSourceRegion?: string;
  }) => Promise<void>;
}

const COUNT_PRESETS = [1, 2, 3, 5, 10];
const TIMER_PRESETS = [
  { label: '15 min', minutes: 15 },
  { label: '30 min', minutes: 30 },
  { label: '1 hr', minutes: 60 },
  { label: '2 hr', minutes: 120 },
  { label: '4 hr', minutes: 240 },
];

function templateSourceTag(source: LaunchTemplateItem['source']): string {
  switch (source) {
    case 'env':
      return 'Primary';
    case 'custom':
      return 'Custom';
    case 'replicated':
      return 'Synced';
    default:
      return 'AWS Detected';
  }
}

export function LaunchForm({
  maxInstances,
  selectedRegion,
  regions,
  templates,
  selectedTemplateId,
  loadingTemplates,
  isAddingTemplate,
  isSyncingAll,
  onSelectRegion,
  onSelectTemplate,
  onRefreshTemplates,
  onAddTemplate,
  onDeleteTemplate,
  onCopyTemplateToAllRegions,
  onOpenRegionsView,
  isLaunching,
  onLaunch,
}: LaunchFormProps) {
  const [countStr, setCountStr] = useState('2');
  const [minutesStr, setMinutesStr] = useState('30');
  const [label, setLabel] = useState('');
  const [error, setError] = useState<string | null>(null);

  // Add Template inline panel state
  const [showAddTemplate, setShowAddTemplate] = useState(false);
  const [newTemplateId, setNewTemplateId] = useState('');
  const [newTemplateLabel, setNewTemplateLabel] = useState('');
  const [addTemplateError, setAddTemplateError] = useState<string | null>(null);

  const allowedRegions = useMemo(
    () => regions.filter((r) => r.allowed),
    [regions]
  );

  const selectedTemplate = useMemo(
    () => templates.find((t) => t.templateId === selectedTemplateId) ?? null,
    [templates, selectedTemplateId]
  );

  const regionMeta = getRegionMetadata(selectedRegion);
  const parsedCount = Number(countStr);
  const parsedMinutes = Number(minutesStr);

  const scheduledShutdownText = useMemo(() => {
    if (!Number.isInteger(parsedMinutes) || parsedMinutes < 1 || parsedMinutes > 1440) {
      return 'Enter a valid duration (1–1440 min)';
    }
    return `Auto-terminates around ${formatIstClock(Date.now() + parsedMinutes * 60_000)}`;
  }, [parsedMinutes]);

  const adjustCount = (delta: number) => {
    const current = Number.isFinite(parsedCount) ? Math.trunc(parsedCount) : 1;
    const next = Math.min(maxInstances, Math.max(1, current + delta));
    setCountStr(String(next));
    setError(null);
  };

  const handleSaveCustomTemplate = async (e: React.FormEvent) => {
    e.preventDefault();
    const checked = validateCustomTemplateInput({
      templateId: newTemplateId,
      region: selectedRegion,
      label: newTemplateLabel,
    });

    if (!checked.ok) {
      setAddTemplateError(checked.error);
      return;
    }

    setAddTemplateError(null);
    const saved = await onAddTemplate({
      templateId: checked.data.templateId,
      region: checked.data.region,
      label: checked.data.label,
    });

    if (saved) {
      setNewTemplateId('');
      setNewTemplateLabel('');
      setShowAddTemplate(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const checked = validateLaunchInput(
      {
        region: selectedRegion,
        count: countStr.trim() === '' ? NaN : Number(countStr),
        durationMinutes: minutesStr.trim() === '' ? NaN : Number(minutesStr),
        label,
        templateId: selectedTemplateId || undefined,
        templateSourceRegion: selectedTemplate?.sourceRegion || selectedRegion,
      },
      maxInstances,
      selectedRegion
    );

    if (!checked.ok) {
      setError(checked.error);
      return;
    }

    setError(null);
    await onLaunch(checked.data);
  };

  const buttonCountLabel =
    Number.isInteger(parsedCount) && parsedCount >= 1
      ? `Launch ${parsedCount} in ${regionMeta.displayName}`
      : `Launch in ${regionMeta.displayName}`;

  const activeTemplateSummary = selectedTemplate
    ? `${selectedTemplate.label} (${selectedTemplate.templateId})`
    : loadingTemplates
      ? 'Detecting launch templates...'
      : 'Auto-sync default template on launch';

  return (
    <section
      aria-labelledby="launch-heading"
      className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5"
    >
      <div className="flex flex-col sm:flex-row sm:items-baseline sm:justify-between gap-1.5 pb-4 border-b border-slate-100">
        <div className="min-w-0">
          <h2 id="launch-heading" className="text-base font-semibold text-slate-900">
            Launch Spot Batch
          </h2>
          <p className="text-sm text-slate-500 mt-0.5 truncate">
            <span className="font-medium text-slate-800">{regionMeta.displayName}</span>{' '}
            <span className="font-mono text-xs">({selectedRegion})</span>{' '}
            <span aria-hidden="true">·</span>{' '}
            <span className="text-slate-600">{activeTemplateSummary}</span>
          </p>
        </div>
        <p className="text-xs font-mono tabular-nums text-slate-600 shrink-0">
          {scheduledShutdownText}
        </p>
      </div>

      {/* Region Dropdown + Launch Template Dropdown + One-Click Copy to All Regions */}
      <div className="mt-4 pb-4 border-b border-slate-100 space-y-3">
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          {/* Region Dropdown */}
          <div className="lg:col-span-5 space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="launch-region-select"
                className="text-xs font-medium text-slate-700 inline-flex items-center gap-1.5"
              >
                <Globe className="w-3.5 h-3.5 text-slate-500" />
                <span>AWS Region ({allowedRegions.length} allowed)</span>
              </label>
              <button
                type="button"
                onClick={onOpenRegionsView}
                className="text-xs font-medium text-sky-700 hover:text-sky-900 underline underline-offset-4 whitespace-nowrap shrink-0 cursor-pointer"
              >
                All Regions
              </button>
            </div>
            <div className="relative">
              <select
                id="launch-region-select"
                value={selectedRegion}
                onChange={(e) => {
                  onSelectRegion(e.target.value);
                  setError(null);
                  setAddTemplateError(null);
                }}
                className="h-11 w-full appearance-none rounded-lg border border-slate-300 bg-white pl-3.5 pr-10 text-sm font-medium text-slate-900 focus:border-sky-700 focus:outline-none focus:ring-2 focus:ring-sky-700/15 cursor-pointer"
              >
                {allowedRegions.length > 0 ? (
                  allowedRegions.map((r) => {
                    const tplCount = r.detectedTemplateCount ?? 0;
                    const suffix =
                      tplCount > 0
                        ? ` · ${tplCount} ${tplCount === 1 ? 'template' : 'templates'}`
                        : r.templateSyncState === 'source' ||
                            r.templateSyncState === 'synced'
                          ? ' · Synced'
                          : '';
                    return (
                      <option key={r.regionCode} value={r.regionCode}>
                        {r.displayName} ({r.regionCode}){suffix}
                      </option>
                    );
                  })
                ) : (
                  <option value={selectedRegion}>
                    {regionMeta.displayName} ({selectedRegion})
                  </option>
                )}
              </select>
              <ChevronDown className="w-4 h-4 text-slate-500 pointer-events-none absolute right-3 top-1/2 -translate-y-1/2" />
            </div>
          </div>

          {/* Launch Template Dropdown */}
          <div className="lg:col-span-7 space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="launch-template-select"
                className="text-xs font-medium text-slate-700 inline-flex items-center gap-1.5"
              >
                <Layers className="w-3.5 h-3.5 text-slate-500" />
                <span>
                  Launch Template{' '}
                  {loadingTemplates
                    ? '(detecting...)'
                    : `(${templates.length} detected in ${selectedRegion})`}
                </span>
              </label>

              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => void onRefreshTemplates(selectedRegion)}
                  disabled={loadingTemplates}
                  aria-label={`Detect templates in ${selectedRegion}`}
                  className="text-xs font-medium text-slate-600 hover:text-slate-900 inline-flex items-center gap-1 disabled:opacity-50 whitespace-nowrap cursor-pointer"
                >
                  <RefreshCw
                    className={`w-3 h-3 ${loadingTemplates ? 'animate-spin' : ''}`}
                  />
                  <span>Detect</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShowAddTemplate((prev) => !prev);
                    setAddTemplateError(null);
                  }}
                  className="text-xs font-medium text-sky-700 hover:text-sky-900 inline-flex items-center gap-1 whitespace-nowrap cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Add Template ID</span>
                </button>
              </div>
            </div>

            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
              <div className="relative flex-1 min-w-0">
                <select
                  id="launch-template-select"
                  value={selectedTemplateId}
                  disabled={loadingTemplates || templates.length === 0}
                  onChange={(e) => {
                    onSelectTemplate(e.target.value);
                    setError(null);
                  }}
                  className="h-11 w-full appearance-none rounded-lg border border-slate-300 bg-white pl-3.5 pr-10 text-sm text-slate-900 disabled:bg-slate-50 disabled:text-slate-500 focus:border-sky-700 focus:outline-none focus:ring-2 focus:ring-sky-700/15 cursor-pointer"
                >
                  {loadingTemplates && templates.length === 0 ? (
                    <option value="">Detecting templates in {selectedRegion}...</option>
                  ) : templates.length === 0 ? (
                    <option value="">
                      No template detected in {selectedRegion} (add ID or copy from source)
                    </option>
                  ) : (
                    templates.map((tpl) => (
                      <option key={tpl.templateId} value={tpl.templateId}>
                        {tpl.label} — {tpl.templateId} ({templateSourceTag(tpl.source)})
                      </option>
                    ))
                  )}
                </select>
                <ChevronDown className="w-4 h-4 text-slate-500 pointer-events-none absolute right-3 top-1/2 -translate-y-1/2" />
              </div>

              <div className="flex items-center gap-2 shrink-0">
                {selectedTemplate?.source === 'custom' && (
                  <button
                    type="button"
                    onClick={() =>
                      void onDeleteTemplate(selectedTemplate.templateId, selectedRegion)
                    }
                    aria-label={`Remove saved template ${selectedTemplate.templateId}`}
                    title="Remove saved custom template"
                    className="h-11 w-11 inline-flex items-center justify-center rounded-lg border border-slate-300 bg-white text-slate-600 hover:bg-red-50 hover:text-red-700 hover:border-red-200 transition-colors shrink-0 cursor-pointer"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                )}

                <button
                  type="button"
                  disabled={isSyncingAll || allowedRegions.length === 0 || !selectedTemplateId}
                  onClick={() =>
                    void onCopyTemplateToAllRegions(selectedTemplateId, selectedRegion)
                  }
                  className="h-11 px-3.5 inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-300 bg-slate-900 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Copy className="w-3.5 h-3.5" />
                  <span>{isSyncingAll ? 'Copying...' : 'Copy to All Regions'}</span>
                </button>
              </div>
            </div>
          </div>
        </div>

        {/* Inline Add Custom Launch Template Form */}
        {showAddTemplate && (
          <form
            onSubmit={handleSaveCustomTemplate}
            className="rounded-lg border border-slate-200 bg-slate-50 p-3.5 space-y-3"
          >
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-semibold text-slate-800">
                Add Launch Template ID for {regionMeta.displayName}{' '}
                <span className="font-mono text-slate-500">({selectedRegion})</span>
              </p>
              <button
                type="button"
                onClick={() => {
                  setShowAddTemplate(false);
                  setAddTemplateError(null);
                }}
                aria-label="Close add template form"
                className="text-slate-500 hover:text-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
              <div className="sm:col-span-5">
                <label htmlFor="new-template-id-input" className="sr-only">
                  AWS Launch Template ID
                </label>
                <input
                  id="new-template-id-input"
                  type="text"
                  placeholder="lt-0123456789abcdef0"
                  value={newTemplateId}
                  onChange={(e) => {
                    setNewTemplateId(e.target.value);
                    setAddTemplateError(null);
                  }}
                  className="h-10 w-full rounded-lg border border-slate-300 bg-white px-3 font-mono text-xs text-slate-900 placeholder:text-slate-400 focus:border-sky-700 focus:outline-none focus:ring-2 focus:ring-sky-700/15"
                />
              </div>

              <div className="sm:col-span-4">
                <label htmlFor="new-template-label-input" className="sr-only">
                  Template Label (optional)
                </label>
                <input
                  id="new-template-label-input"
                  type="text"
                  maxLength={48}
                  placeholder="Label (optional, e.g. GPU Worker)"
                  value={newTemplateLabel}
                  onChange={(e) => {
                    setNewTemplateLabel(e.target.value);
                    setAddTemplateError(null);
                  }}
                  className="h-10 w-full rounded-lg border border-slate-300 bg-white px-3 text-xs text-slate-900 placeholder:text-slate-400 focus:border-sky-700 focus:outline-none focus:ring-2 focus:ring-sky-700/15"
                />
              </div>

              <div className="sm:col-span-3 flex items-center gap-2">
                <button
                  type="submit"
                  disabled={isAddingTemplate}
                  className="h-10 flex-1 px-3 rounded-lg bg-sky-700 text-xs font-semibold text-white hover:bg-sky-800 disabled:opacity-60 whitespace-nowrap cursor-pointer"
                >
                  {isAddingTemplate ? 'Verifying...' : 'Save Template'}
                </button>
              </div>
            </div>

            {addTemplateError && (
              <p role="alert" className="text-xs text-red-700">
                {addTemplateError}
              </p>
            )}
          </form>
        )}
      </div>

      <form onSubmit={handleSubmit} noValidate className="mt-4 space-y-4">
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          {/* Instance count control */}
          <div className="lg:col-span-4 space-y-2.5">
            <label
              htmlFor="instance-count-input"
              className="block text-sm font-medium text-slate-800"
            >
              Instance count
            </label>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => adjustCount(-1)}
                aria-label="Decrease instance count"
                className="h-11 w-11 shrink-0 inline-flex items-center justify-center rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-700 transition-colors cursor-pointer"
              >
                <Minus className="w-4 h-4" />
              </button>
              <input
                id="instance-count-input"
                type="number"
                inputMode="numeric"
                min={1}
                max={maxInstances}
                value={countStr}
                onChange={(e) => {
                  setCountStr(e.target.value);
                  setError(null);
                }}
                className="h-11 w-full rounded-lg border border-slate-300 bg-white px-3 text-center font-mono text-base font-medium tabular-nums text-slate-900 focus:border-sky-700 focus:outline-none focus:ring-2 focus:ring-sky-700/15"
              />
              <button
                type="button"
                onClick={() => adjustCount(1)}
                aria-label="Increase instance count"
                className="h-11 w-11 shrink-0 inline-flex items-center justify-center rounded-lg border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-700 transition-colors cursor-pointer"
              >
                <Plus className="w-4 h-4" />
              </button>
            </div>
            <div className="flex flex-wrap gap-1.5" role="group" aria-label="Quick instance counts">
              {COUNT_PRESETS.filter((n) => n <= maxInstances).map((n) => {
                const active = parsedCount === n;
                return (
                  <button
                    key={n}
                    type="button"
                    onClick={() => {
                      setCountStr(String(n));
                      setError(null);
                    }}
                    className={`h-9 min-w-[44px] px-3 rounded-md text-xs font-mono font-medium tabular-nums transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      active
                        ? 'bg-slate-900 text-white'
                        : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                    }`}
                  >
                    {n}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Auto-terminate timer control */}
          <div className="lg:col-span-5 space-y-2.5">
            <label
              htmlFor="timer-minutes-input"
              className="block text-sm font-medium text-slate-800"
            >
              Auto-terminate after (minutes)
            </label>
            <div className="relative">
              <input
                id="timer-minutes-input"
                type="number"
                inputMode="numeric"
                min={1}
                max={1440}
                value={minutesStr}
                onChange={(e) => {
                  setMinutesStr(e.target.value);
                  setError(null);
                }}
                className="h-11 w-full rounded-lg border border-slate-300 bg-white pl-3.5 pr-16 font-mono text-base font-medium tabular-nums text-slate-900 focus:border-sky-700 focus:outline-none focus:ring-2 focus:ring-sky-700/15"
              />
              <span className="pointer-events-none absolute right-3.5 top-1/2 -translate-y-1/2 text-xs text-slate-500">
                minutes
              </span>
            </div>
            <div className="flex flex-wrap gap-1.5" role="group" aria-label="Quick timer durations">
              {TIMER_PRESETS.map((preset) => {
                const active = parsedMinutes === preset.minutes;
                return (
                  <button
                    key={preset.minutes}
                    type="button"
                    onClick={() => {
                      setMinutesStr(String(preset.minutes));
                      setError(null);
                    }}
                    className={`h-9 px-3 rounded-md text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      active
                        ? 'bg-slate-900 text-white'
                        : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                    }`}
                  >
                    {preset.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Batch label */}
          <div className="lg:col-span-3 space-y-2.5">
            <label
              htmlFor="batch-label-input"
              className="block text-sm font-medium text-slate-800"
            >
              Batch label <span className="font-normal text-slate-400">(optional)</span>
            </label>
            <input
              id="batch-label-input"
              type="text"
              maxLength={48}
              placeholder={`e.g. ${selectedRegion}-run`}
              value={label}
              onChange={(e) => {
                setLabel(e.target.value);
                setError(null);
              }}
              className="h-11 w-full rounded-lg border border-slate-300 bg-white px-3.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-sky-700 focus:outline-none focus:ring-2 focus:ring-sky-700/15"
            />
            <p className="text-xs text-slate-500 leading-relaxed">
              Tagged on EC2 for multi-region tracking and auto-cleanup.
            </p>
          </div>
        </div>

        {error && (
          <div
            role="alert"
            className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-800"
          >
            {error}
          </div>
        )}

        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pt-1">
          <p className="text-xs text-slate-500">
            Instances terminate automatically on the server when the countdown reaches zero, across every region.
          </p>
          <button
            type="submit"
            disabled={isLaunching}
            className="h-11 px-5 inline-flex items-center justify-center gap-2 rounded-lg bg-sky-700 text-sm font-semibold text-white hover:bg-sky-800 disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Play className="w-4 h-4 fill-current" />
            <span>{isLaunching ? 'Launching...' : buttonCountLabel}</span>
          </button>
        </div>
      </form>
    </section>
  );
}
