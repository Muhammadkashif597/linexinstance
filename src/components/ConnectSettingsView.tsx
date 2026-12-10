import React, { useState } from 'react';
import { Check, Copy } from 'lucide-react';
import type { ConnectFormatMode, ConnectPreferences } from '../types/spot';
import { copyToClipboard } from '../utils/clipboard';
import { formatConnectString } from '../utils/spotFleet';

interface ConnectSettingsViewProps {
  prefs: ConnectPreferences;
  onChange: (next: ConnectPreferences) => void;
}

const FORMAT_OPTIONS: {
  id: ConnectFormatMode;
  title: string;
  description: string;
}[] = [
  {
    id: 'ip',
    title: 'Raw Public IP',
    description: 'Copies only the IPv4 address for pasting into any client.',
  },
  {
    id: 'ssh',
    title: 'SSH Command',
    description: 'Copies a ready-to-run terminal command with your username and port.',
  },
  {
    id: 'host_port',
    title: 'IP : Port',
    description: 'Copies host:port for game servers, proxies, or custom TCP services.',
  },
  {
    id: 'rdp',
    title: 'Windows RDP Address',
    description: 'Copies IP with RDP port (defaults to 3389) for Remote Desktop.',
  },
];

export function ConnectSettingsView({ prefs, onChange }: ConnectSettingsViewProps) {
  const [copiedPreview, setCopiedPreview] = useState(false);
  const sampleString = formatConnectString('13.232.114.28', prefs);

  const handleCopyPreview = async () => {
    const ok = await copyToClipboard(sampleString);
    if (ok) {
      setCopiedPreview(true);
      window.setTimeout(() => setCopiedPreview(false), 1800);
    }
  };

  return (
    <div className="space-y-6 max-w-3xl">
      <section className="bg-white border border-slate-200 rounded-xl p-5 sm:p-6 space-y-5">
        <div className="pb-4 border-b border-slate-100">
          <h2 className="text-base font-semibold text-slate-900">
            One-Click Copy Format
          </h2>
          <p className="text-sm text-slate-500 mt-0.5">
            Choose what gets copied alongside each instance&apos;s public IP in Fleet Control.
          </p>
        </div>

        <fieldset className="space-y-2.5">
          <legend className="sr-only">Connection format</legend>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {FORMAT_OPTIONS.map((option) => {
              const selected = prefs.mode === option.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  onClick={() => onChange({ ...prefs, mode: option.id })}
                  className={`text-left p-4 rounded-lg border transition-colors cursor-pointer ${
                    selected
                      ? 'border-sky-700 bg-sky-50/50'
                      : 'border-slate-200 bg-white hover:bg-slate-50'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-semibold text-slate-900">
                      {option.title}
                    </span>
                    <span
                      className={`text-xs font-medium ${
                        selected ? 'text-sky-800' : 'text-slate-400'
                      }`}
                    >
                      {selected ? 'Active' : 'Select'}
                    </span>
                  </div>
                  <p className="text-xs text-slate-500 mt-1.5 leading-relaxed">
                    {option.description}
                  </p>
                </button>
              );
            })}
          </div>
        </fieldset>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2">
          <div className="space-y-1.5">
            <label
              htmlFor="ssh-user-input"
              className="block text-sm font-medium text-slate-800"
            >
              SSH username
            </label>
            <input
              id="ssh-user-input"
              type="text"
              value={prefs.sshUser}
              onChange={(e) => onChange({ ...prefs, sshUser: e.target.value })}
              placeholder="ubuntu"
              className="h-11 w-full rounded-lg border border-slate-300 bg-white px-3.5 font-mono text-sm text-slate-900 focus:border-sky-700 focus:outline-none focus:ring-2 focus:ring-sky-700/15"
            />
            <p className="text-xs text-slate-500">
              Common defaults: ubuntu, ec2-user, admin, debian
            </p>
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="connect-port-input"
              className="block text-sm font-medium text-slate-800"
            >
              Target port
            </label>
            <input
              id="connect-port-input"
              type="number"
              min={1}
              max={65535}
              value={prefs.port}
              onChange={(e) => {
                const val = Number(e.target.value);
                onChange({
                  ...prefs,
                  port: Number.isFinite(val) ? val : 22,
                });
              }}
              className="h-11 w-full rounded-lg border border-slate-300 bg-white px-3.5 font-mono text-sm tabular-nums text-slate-900 focus:border-sky-700 focus:outline-none focus:ring-2 focus:ring-sky-700/15"
            />
            <p className="text-xs text-slate-500">
              Use 22 for SSH, 3389 for RDP, or your custom service port.
            </p>
          </div>
        </div>

        <div className="pt-3 border-t border-slate-100">
          <p className="text-xs font-medium text-slate-500 mb-2">Live copy preview</p>
          <div className="flex items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50 px-4 py-3">
            <code className="font-mono text-sm font-medium text-slate-900 truncate">
              {sampleString}
            </code>
            <button
              type="button"
              onClick={handleCopyPreview}
              className="h-9 px-3 inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white text-xs font-medium text-slate-700 hover:bg-slate-100 whitespace-nowrap shrink-0 cursor-pointer"
            >
              {copiedPreview ? (
                <>
                  <Check className="w-3.5 h-3.5 text-emerald-700" />
                  <span>Copied</span>
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5" />
                  <span>Test Copy</span>
                </>
              )}
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}
