import { expect,test } from 'bun:test';
import { assess } from './run.ts';

test('frozen arms differ only at their intended boundaries',()=>{
  const unknown={blocks:[{type:'not-in-catalog'}]};
  expect(assess('baseline',unknown)).toBeUndefined();
  expect(assess('prompt-only',unknown)).toBeTruthy();
  const spec={blocks:[{type:'tabs',tabs:[{id:'a',label:'A',blocks:[{type:'evidence',claim:'Last check',cardId:'c-13',attachmentId:'check-2'}]}]}]};
  expect(assess('prompt-only',spec)).toBeTruthy(); expect(assess('inline',spec)).toBeUndefined();
  spec.blocks[0]!.tabs[0]!.blocks[0]!.attachmentId='invented';expect(assess('inline',spec)).toBeTruthy();
});
