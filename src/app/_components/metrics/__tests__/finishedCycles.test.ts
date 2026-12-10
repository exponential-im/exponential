import { describe, expect, it } from 'vitest';
import { finishedCycles } from '../format';

const now = new Date('2026-12-10T12:00:00Z');
const row = (name: string, status: string, endDate: string | null) => ({
  name,
  status,
  endDate: endDate ? new Date(endDate) : null,
});

describe('finishedCycles', () => {
  it('stops before the active cycle and drops the planned ones after it', () => {
    const rows = [
      row('Cycle 20', 'COMPLETED', '2026-11-20'),
      row('Cycle 21', 'COMPLETED', '2026-12-04'),
      row('Cycle 22', 'ACTIVE', '2026-12-18'),
      row('Cycle 23', 'PLANNED', '2027-01-01'),
    ];
    expect(finishedCycles(rows, now).map((r) => r.name)).toEqual(['Cycle 20', 'Cycle 21']);
  });

  it('treats a cycle still within its dates as running even if not marked ACTIVE', () => {
    const rows = [
      row('Cycle 1', 'COMPLETED', '2026-12-01'),
      row('Cycle 2', 'PLANNED', '2026-12-15'),
    ];
    expect(finishedCycles(rows, now).map((r) => r.name)).toEqual(['Cycle 1']);
  });

  it('keeps undated imported history and everything when no cycle is running', () => {
    const rows = [
      row('Cycle 1', 'PLANNED', null),
      row('Cycle 2', 'COMPLETED', '2026-11-01'),
    ];
    expect(finishedCycles(rows, now)).toHaveLength(2);
  });

  it('keeps a cycle marked COMPLETED before its end date', () => {
    const rows = [
      row('Cycle 1', 'COMPLETED', '2026-12-01'),
      row('Cycle 2', 'COMPLETED', '2026-12-15'),
    ];
    expect(finishedCycles(rows, now)).toHaveLength(2);
  });

  it('keeps finished cycles that come after an overlapping running one', () => {
    const rows = [
      row('Month', 'ACTIVE', '2026-12-31'),
      row('Week 1', 'COMPLETED', '2026-12-05'),
      row('Week 2', 'COMPLETED', '2026-12-09'),
    ];
    expect(finishedCycles(rows, now).map((r) => r.name)).toEqual(['Week 1', 'Week 2']);
  });

  it('accepts dates serialised as strings', () => {
    const rows = [
      { status: 'COMPLETED', endDate: '2026-12-01T00:00:00Z' },
      { status: 'PLANNED', endDate: '2026-12-20T00:00:00Z' },
    ];
    expect(finishedCycles(rows, now)).toHaveLength(1);
  });
});
