import { describe, expect, it } from 'vitest';
import { LaneCreate, LanePatch } from './lane.js';
import {
  effectiveRunProfile,
  normalizeRunProfile,
  RunProfile,
  runProfileProvider,
  runProfileSet,
  type RunProfile as Profile,
} from './run-profile.js';
import { TaskCreate, TaskPatch } from './task.js';

describe('RunProfile (VM-1910)', () => {
  it('takes an account name or provider:<p>, a model, an effort and allow_fallback (default false)', () => {
    expect(RunProfile.parse({ account: 'claude-max', model: 'claude-opus-5-5', effort: 'high' })).toEqual({
      account: 'claude-max',
      model: 'claude-opus-5-5',
      effort: 'high',
      allow_fallback: false,
    });
    expect(RunProfile.parse({ account: 'provider:codex', allow_fallback: true })).toEqual({
      account: 'provider:codex',
      allow_fallback: true,
    });
    expect(RunProfile.parse({})).toEqual({ allow_fallback: false });
  });

  it('refuses an unknown provider, an unknown effort and empty or multi-line values', () => {
    const bad = RunProfile.safeParse({ account: 'provider:gemini' });
    expect(bad.success).toBe(false);
    expect(bad.error?.issues[0]?.path).toEqual(['account']);
    expect(bad.error?.issues[0]?.message).toBe('an account name or provider:claude / provider:codex');
    expect(RunProfile.safeParse({ effort: 'huge' }).error?.issues[0]?.path).toEqual(['effort']);
    expect(RunProfile.safeParse({ model: '  ' }).success).toBe(false);
    expect(RunProfile.safeParse({ account: 'a\nb' }).success).toBe(false);
    expect(RunProfile.safeParse({ allow_fallback: 'yes' }).success).toBe(false);
  });

  it('is optional and nullable on task and lane bodies', () => {
    expect(TaskCreate.parse({ title: 'T', run_profile: { effort: 'low' } }).run_profile).toEqual({
      effort: 'low',
      allow_fallback: false,
    });
    expect(TaskCreate.parse({ title: 'T' }).run_profile).toBeUndefined();
    expect(TaskPatch.parse({ run_profile: null }).run_profile).toBeNull();
    expect(LanePatch.parse({ run_profile: null }).run_profile).toBeNull();
    const lane = LaneCreate.parse({
      name: 'L',
      owned_paths: ['web/**'],
      justification: 'the web pages only',
      run_profile: { account: 'provider:claude' },
    });
    expect(lane.run_profile).toEqual({ account: 'provider:claude', allow_fallback: false });
  });

  it('runProfileProvider reads provider:<p>', () => {
    expect(runProfileProvider('provider:claude')).toBe('claude');
    expect(runProfileProvider('provider:codex')).toBe('codex');
    expect(runProfileProvider('provider:gemini')).toBeNull();
    expect(runProfileProvider('claude-max')).toBeNull();
  });

  it('normalizeRunProfile drops unset fields and turns an empty profile into null', () => {
    expect(normalizeRunProfile(null)).toBeNull();
    expect(normalizeRunProfile({})).toBeNull();
    expect(normalizeRunProfile({ allow_fallback: false })).toBeNull();
    expect(normalizeRunProfile({ allow_fallback: true })).toEqual({ allow_fallback: true });
    expect(normalizeRunProfile({ account: ' a ', model: undefined, effort: 'max' })).toEqual({
      account: 'a',
      effort: 'max',
      allow_fallback: false,
    });
    expect(runProfileSet({ allow_fallback: false })).toBe(false);
    expect(runProfileSet({ model: 'm' })).toBe(true);
  });
});

describe('effectiveRunProfile (VM-1910)', () => {
  const task: Profile = { effort: 'low', allow_fallback: false };
  const lane: Profile = { account: 'claude-max', model: 'claude-opus-5-5', allow_fallback: true };

  it("is the task's profile when it sets anything, whole (never mixed with the lane's)", () => {
    expect(effectiveRunProfile({ run_profile: task }, { run_profile: lane })).toBe(task);
  });

  it("falls back to the lane's, else null", () => {
    expect(effectiveRunProfile({ run_profile: null }, { run_profile: lane })).toBe(lane);
    expect(effectiveRunProfile({}, { run_profile: lane })).toBe(lane);
    expect(effectiveRunProfile({ run_profile: { allow_fallback: false } }, { run_profile: lane })).toBe(lane);
    expect(effectiveRunProfile({ run_profile: null }, null)).toBeNull();
    expect(effectiveRunProfile(null, { run_profile: null })).toBeNull();
    expect(effectiveRunProfile(undefined, undefined)).toBeNull();
  });
});
