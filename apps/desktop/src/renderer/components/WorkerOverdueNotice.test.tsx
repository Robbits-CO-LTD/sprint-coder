import { fixtureExecution } from '../../../../../packages/contracts/src/team-detail-fixture';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { WorkerOverdueNotice } from './WorkerOverdueNotice';

describe('見込みを過ぎた仕事の知らせ', () => {
  it('過ぎた時だけ、見込みの分と一緒に出す', () => {
    const execution = { ...fixtureExecution(1), expectedMinutes: 40 };
    const show = (value: Parameters<typeof WorkerOverdueNotice>[0]['execution']) =>
      renderToStaticMarkup(<WorkerOverdueNotice execution={value} />);
    expect(show({ ...execution, overdue: true })).toContain(
      '見込みより長くかかっています（見込み 40分）',
    );
    expect(show(execution)).toBe('');
    expect(show(null)).toBe('');
  });
});
