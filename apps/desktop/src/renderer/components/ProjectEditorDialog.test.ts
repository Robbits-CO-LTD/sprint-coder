import { PROJECT_FOLDER_LIMIT } from '@sprint-coder/contracts';
import { describe, expect, it } from 'vitest';
import {
  MAX_PROJECT_FOLDERS,
  draftFoldersFromPicker,
  folderInputs,
  normalizePrimary,
  type DraftProjectFolder,
} from './ProjectEditorDialog';

const draft = (path: string, role: 'primary' | 'secondary', id?: string): DraftProjectFolder => ({
  ...(id === undefined ? {} : { id }),
  path,
  label: path.split('/').at(-1) ?? path,
  role,
  status: 'available',
});

describe('Project folder editor projection', () => {
  it('adds picked folders after the listed ones, keeping the main folder and existing IDs', () => {
    const result = draftFoldersFromPicker(
      [draft('/workspace/one', 'primary', 'root-1')],
      [
        { path: '/workspace/two', label: 'two' },
        { path: '/workspace/one', label: 'one' },
        { path: '/workspace/three', label: 'three' },
      ],
    );

    expect(result).toMatchObject([
      { id: 'root-1', path: '/workspace/one', role: 'primary' },
      { path: '/workspace/two', role: 'secondary' },
      { path: '/workspace/three', role: 'secondary' },
    ]);
    expect(result[1]).not.toHaveProperty('id');
  });

  it('makes the first picked folder the main one when nothing is listed yet', () => {
    expect(
      draftFoldersFromPicker(
        [],
        [
          { path: '/workspace/two', label: 'two' },
          { path: '/workspace/three', label: 'three' },
        ],
      ).map(({ path, role }) => [path, role]),
    ).toEqual([
      ['/workspace/two', 'primary'],
      ['/workspace/three', 'secondary'],
    ]);
  });

  it('promotes the first remaining folder when Primary is removed', () => {
    expect(
      normalizePrimary([
        draft('/workspace/two', 'secondary'),
        draft('/workspace/three', 'secondary'),
      ]).map(({ role }) => role),
    ).toEqual(['primary', 'secondary']);
    expect(normalizePrimary([])).toEqual([]);
  });

  it('omits absent optional IDs from the strict IPC input', () => {
    const inputs = folderInputs([draft('/workspace/one', 'primary')]);
    expect(inputs).toEqual([{ path: '/workspace/one', label: 'one', role: 'primary' }]);
    expect(inputs[0]).not.toHaveProperty('id');
  });
});

describe('MAX_PROJECT_FOLDERS', () => {
  it('matches the shared Project folder limit', () => {
    expect(MAX_PROJECT_FOLDERS).toBe(PROJECT_FOLDER_LIMIT);
  });
});
