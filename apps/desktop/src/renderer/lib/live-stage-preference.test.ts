// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from 'vitest';
import {
  closeStage,
  dismissStage,
  effectiveStageMotion,
  openStage,
  openStageByDefault,
  settleStage,
  stageOverInput,
  stepStageAside,
  resetStagePreferenceForTest,
  setStageMotion,
  stageChoice,
  stageMotion,
} from './live-stage-preference';

beforeEach(() => {
  window.localStorage.clear();
  resetStagePreferenceForTest();
});

describe('the live stage preferences', () => {
  it('steps aside only while it came up by itself, and remembers no choice for it', () => {
    openStageByDefault('task');
    expect(stageOverInput('task')).toBe(true);
    stepStageAside('task');
    expect(stageChoice('task')).toBeUndefined();
    openStageByDefault('task');
    settleStage('task');
    stepStageAside('task'); // the focus has moved on: writing elsewhere does not close it
    expect(stageChoice('task')).toBe('open');
    dismissStage('task');
    openStage('task'); // the person's own press
    expect(stageOverInput('task')).toBe(false);
  });

  it('remembers a closed stage across launches and never reopens it by default', () => {
    openStageByDefault('task');
    expect(stageChoice('task')).toBe('open');
    closeStage('task');
    expect(stageChoice('task')).toBe('closed');

    resetStagePreferenceForTest(); // a new launch reads the store again
    expect(stageChoice('task')).toBe('closed');
    openStageByDefault('task');
    expect(stageChoice('task')).toBe('closed');

    openStage('task'); // the person's own press wins, and clears the memory
    expect(stageChoice('task')).toBe('open');
    resetStagePreferenceForTest();
    expect(stageChoice('task')).toBeUndefined();
  });

  it('remembers leaving the stage as a choice, whenever it is made', () => {
    openStageByDefault('task');
    dismissStage('task');
    expect(stageChoice('task')).toBe('closed');
    expect(stageChoice('other')).toBeUndefined();

    // The next Team work in the same Task, in this launch or a later one, does not reopen it.
    openStageByDefault('task');
    expect(stageChoice('task')).toBe('closed');
    resetStagePreferenceForTest();
    openStageByDefault('task');
    expect(stageChoice('task')).toBe('closed');
  });

  it('keeps the chosen motion, and lets the OS setting win over it', () => {
    expect(stageMotion()).toBe('full');
    setStageMotion('none');
    resetStagePreferenceForTest();
    expect(stageMotion()).toBe('none');
    expect(effectiveStageMotion('full', true)).toBe('calm');
    expect(effectiveStageMotion('full', false)).toBe('full');
    expect(effectiveStageMotion('none', true)).toBe('none');
    expect(effectiveStageMotion('calm', true)).toBe('calm');
  });

  it('falls back to the defaults on a broken store', () => {
    window.localStorage.setItem('sprint-coder:live-stage-motion', 'loud');
    window.localStorage.setItem('sprint-coder:live-stage-closed', '{oops');
    resetStagePreferenceForTest();
    expect(stageMotion()).toBe('full');
    expect(stageChoice('task')).toBeUndefined();
  });
});
