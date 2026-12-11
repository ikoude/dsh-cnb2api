// 模型清单解析：去重、去空白、保序、空值兜底。
import test from 'node:test';
import assert from 'node:assert/strict';
import { modelsOf } from '../lib/models.mjs';

test('modelsOf：去重、去空白、保留书写顺序', () => {
  assert.deepEqual(modelsOf({ models: 'a, b,a , ,b' }), ['a', 'b']);
  assert.deepEqual(modelsOf({ models: 'm1,m2,m1' }), ['m1', 'm2']);
});

test('modelsOf：空/缺省回退到默认模型', () => {
  assert.deepEqual(modelsOf({ models: '' }), ['deepseek-v4.1-flash']);
  assert.deepEqual(modelsOf({}), ['deepseek-v4.1-flash']);
  assert.deepEqual(modelsOf({ models: '  ,  ' }), ['deepseek-v4.1-flash']);
});
