/**
 * The verification level (task VM-1756): quick / standard / thorough at the top of Settings › Work cycle (global and
 * project), one line each. Picking one stages `verification.level` for the page's Save bar. A verification setting a
 * layer sets wins over the level: those are listed as its exceptions (with where they are set), and the ones this page
 * sets can be cleared in one go. The details (every key the level covers, plus the test focus areas, subagents and
 * the pre-merge gate's shared areas and commands, which no level sets) open under it as the usual setting rows.
 */
import {
  settingMeta,
  VERIFICATION_KEYS,
  VERIFICATION_LEVEL_INFO,
  VERIFICATION_LEVELS,
  VERIFICATION_PRESET_KEYS,
  VERIFICATION_PRESETS,
  verificationExceptions,
  type VerificationLevel,
  type VerificationPresetKey,
} from '@vibem/shared';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import type { ConfigEditing } from '../../ui/ConfigEditor.js';
import { displayValue, type ConfigRow } from '../../ui/config.js';
import { Card, CardHeader, Pill } from '../../ui/kit.js';
import { Button } from '../controls.js';
import { configValue, stageValue } from './GeneralSettings.js';

const isLevel = (v: unknown): v is VerificationLevel => (VERIFICATION_LEVELS as readonly unknown[]).includes(v);

/** The level the page shows: the staged one, else the effective one. */
export function levelOf(rows: readonly ConfigRow[], editing: ConfigEditing): VerificationLevel {
  const v = configValue(rows, editing, 'verification.level');
  return isLevel(v) ? v : 'standard';
}

/** Whether a preset key is set by a layer (an edit staged here, or a row whose value a layer set). */
function setByLayer(rows: readonly ConfigRow[], editing: ConfigEditing, path: string): boolean {
  const p = editing.pending.get(path);
  if (p?.kind === 'set') return true;
  const row = rows.find((r) => r.path === path);
  if (!row) return false;
  if (p?.kind === 'reset') return row.overridden.some((o) => o.source !== 'default');
  return row.source !== 'default';
}

/** A preset key's value under `level`: a value a layer sets wins, else the level's. */
export function levelValue(
  rows: readonly ConfigRow[],
  editing: ConfigEditing,
  level: VerificationLevel,
  path: VerificationPresetKey,
): unknown {
  return setByLayer(rows, editing, path) ? configValue(rows, editing, path) : VERIFICATION_PRESETS[level][path];
}

/** Where an exception is set, as the page says it. */
function whereSet(rows: readonly ConfigRow[], editing: ConfigEditing, path: string, layer: 'global' | 'project') {
  if (editing.pending.has(path)) return 'unsaved';
  const source = rows.find((r) => r.path === path)?.source;
  if (source === layer) return 'set here';
  return source === 'global' ? 'from the platform' : `from ${source}`;
}

/** The level's rows of a page (the details), in the order of its keys. */
export function verificationRows(rows: readonly ConfigRow[]): ConfigRow[] {
  return VERIFICATION_KEYS.filter((k) => k !== 'verification.level').flatMap((k) => rows.filter((r) => r.path === k));
}

export function VerificationLevelCard({
  rows,
  editing,
  layer,
  details,
  open: openFromLink = false,
}: {
  rows: readonly ConfigRow[];
  editing: ConfigEditing;
  layer: 'global' | 'project';
  /** The detail rows as the page's setting table. */
  details: (rows: ConfigRow[]) => ReactNode;
  /** A `?setting=` link to one of the level's keys opens the details. */
  open?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const current = levelOf(rows, editing);
  const exceptions = verificationExceptions(current, (k) => levelValue(rows, editing, current, k));
  const own = VERIFICATION_PRESET_KEYS.filter(
    (k) => rows.find((r) => r.path === k)?.source === layer && editing.pending.get(k)?.kind !== 'reset',
  );
  const staged = VERIFICATION_KEYS.some((k) => editing.pending.has(k));
  const showDetails = open || openFromLink;
  const intro =
    layer === 'project'
      ? 'How strictly this project’s work is checked.'
      : 'How strictly work is checked; a project can pick its own level.';
  return (
    <Card>
      <CardHeader
        title="Verification level"
        right={
          <span className="flex items-center gap-2">
            {staged ? <Pill tone="yellow">unsaved</Pill> : null}
            <Pill tone={current === 'quick' ? 'yellow' : current === 'thorough' ? 'green' : 'gray'}>
              {VERIFICATION_LEVEL_INFO[current].label}
            </Pill>
          </span>
        }
      />
      <p className="border-b border-bd px-4 py-2 text-[12px] text-tx3">
        <span className="block max-w-[72ch]">
          {`${intro} The level sets the verification settings below; one a layer sets wins and is listed as an ` +
            'exception. Tasks can ask for more checks in their own Verification field.'}
        </span>
      </p>
      <div role="radiogroup" aria-label="Verification level" className="flex flex-col divide-y divide-bd">
        {VERIFICATION_LEVELS.map((level) => {
          const info = VERIFICATION_LEVEL_INFO[level];
          const on = level === current;
          return (
            <button
              key={level}
              type="button"
              role="radio"
              aria-checked={on}
              data-level={level}
              onClick={() => {
                if (!on) stageValue(rows, editing, 'verification.level', level);
              }}
              className={`flex w-full min-w-0 items-start gap-3 px-4 py-2.5 text-left max-md:py-3 ${on ? 'bg-s2' : 'hover:bg-s2'}`}
            >
              <span
                aria-hidden="true"
                className={`mt-1 h-3.5 w-3.5 shrink-0 rounded-full border ${on ? 'border-ac bg-ac' : 'border-bd'}`}
              />
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className={`text-[13px] text-tx ${on ? 'font-semibold' : ''}`}>
                  {info.label}
                  {level === 'standard' ? <span className="font-normal text-tx3"> · built-in</span> : null}
                </span>
                <span className="text-[12px] text-tx2">{info.line}</span>
              </span>
            </button>
          );
        })}
      </div>
      {exceptions.length ? (
        <div className="border-t border-bd px-4 py-2.5" data-testid="verification-exceptions">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="text-[12px] font-semibold text-tx2">
              {`${exceptions.length} exception${exceptions.length === 1 ? '' : 's'} to ${VERIFICATION_LEVEL_INFO[current].label}`}
            </span>
            {own.length ? (
              <Button
                onClick={() => {
                  for (const k of own) editing.edit(k, { kind: 'reset' });
                }}
              >
                {layer === 'project' ? 'Clear this project’s exceptions' : 'Clear the exceptions'}
              </Button>
            ) : null}
          </div>
          <ul className="mt-1.5 flex flex-col gap-1">
            {exceptions.map((k) => (
              <li key={k} className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-[12px]" data-exception={k}>
                <span className="text-tx">{settingMeta(k)?.label ?? k}</span>
                <span className="font-mono break-all text-yellow">
                  {displayValue(k, levelValue(rows, editing, current, k))}
                </span>
                <span className="text-tx3">
                  {`(level: ${displayValue(k, VERIFICATION_PRESETS[current][k])}; ${whereSet(rows, editing, k, layer)})`}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <div className="border-t border-bd">
        <button
          type="button"
          aria-expanded={showDetails}
          onClick={() => setOpen((o) => !o)}
          className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-[12px] text-tx2 hover:bg-s2 max-md:py-3"
        >
          {showDetails ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
          Show the settings: each verification setting, test focus areas, subagents, the pre-merge gate
        </button>
        {showDetails ? <div className="border-t border-bd">{details(verificationRows(rows))}</div> : null}
      </div>
    </Card>
  );
}
