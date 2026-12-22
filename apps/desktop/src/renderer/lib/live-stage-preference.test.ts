// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from 'vitest';
import {
  closeStage,
  dismissStage,
  effectiveStageMotion,
  openStage,
  openStageByDefault,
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
