import { describe, expect, it } from 'vitest';
import { describeOperator, operatorLabel } from './operatorNames';

describe('engine-derived operator names', () => {
  it('mirrors catalog::stage_owner: a non-empty owner and an all-digit stage index', () => {
    expect(describeOperator('orders_by_account$stage1')).toEqual({ owner: 'orders_by_account', role: 'stage', stageIndex: '1' });
    expect(describeOperator('a$stage1$stage2')).toEqual({ owner: 'a$stage1', role: 'stage', stageIndex: '2' });
    expect(describeOperator('$stage1').role).toBe('operator');
    expect(describeOperator('orders$stage').role).toBe('operator');
    expect(describeOperator('orders$stage1a').role).toBe('operator');
  });

  it('labels view-result operators and leaves plain operators unchanged', () => {
    expect(describeOperator('positions::view')).toEqual({ owner: 'positions', role: 'view result' });
    expect(describeOperator('::view').role).toBe('operator');
    expect(operatorLabel('orders_by_account$stage1')).toBe('orders_by_account · internal stage 1');
    expect(operatorLabel('positions::view')).toBe('positions · view result');
    expect(operatorLabel('tick_totals')).toBe('tick_totals');
  });
});
