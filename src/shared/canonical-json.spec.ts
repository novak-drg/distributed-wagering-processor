import { describe, expect, it } from 'bun:test';
import { canonicalJson } from './canonical-json.ts';
import { Money } from './money.ts';

describe('canonicalJson', () => {
  it('serializes primitives like JSON.stringify', () => {
    expect(canonicalJson('a"b')).toBe('"a\\"b"');
    expect(canonicalJson(true)).toBe('true');
    expect(canonicalJson(null)).toBe('null');
    expect(canonicalJson(42)).toBe('42');
    expect(canonicalJson(-1.5)).toBe('-1.5');
  });

  it('sorts object keys recursively and writes no whitespace', () => {
    const value = { b: 1, a: { d: [3, { z: true, y: false }], c: 'x' } };

    expect(canonicalJson(value)).toBe('{"a":{"c":"x","d":[3,{"y":false,"z":true}]},"b":1}');
  });

  it('produces the same output regardless of key insertion order', () => {
    const first = { providerId: 'p', money: { amount: '25.00', currency: 'BRL' }, kind: 'BET' };
    const second = { kind: 'BET', money: { currency: 'BRL', amount: '25.00' }, providerId: 'p' };

    expect(canonicalJson(first)).toBe(canonicalJson(second));
  });

  it('sorts keys by UTF-16 code unit, like the default Array#sort', () => {
    expect(canonicalJson({ b: 1, B: 2, a: 3, _: 4, '10': 5, '9': 6 })).toBe(
      '{"10":5,"9":6,"B":2,"_":4,"a":3,"b":1}',
    );
  });

  it('keeps array order', () => {
    expect(canonicalJson(['b', 'a', ['d', 'c']])).toBe('["b","a",["d","c"]]');
  });

  it('omits properties whose value is undefined', () => {
    expect(canonicalJson({ a: 1, reference: undefined })).toBe('{"a":1}');
    expect(canonicalJson({ a: 1, reference: undefined })).toBe(canonicalJson({ a: 1 }));
  });

  it('accepts objects without a prototype', () => {
    const value = Object.assign(Object.create(null) as Record<string, unknown>, { b: 2, a: 1 });

    expect(canonicalJson(value)).toBe('{"a":1,"b":2}');
  });

  it('accepts the same object twice when there is no cycle', () => {
    const shared = { amount: '1.00' };

    expect(canonicalJson({ a: shared, b: shared })).toBe(
      '{"a":{"amount":"1.00"},"b":{"amount":"1.00"}}',
    );
  });

  it('accepts a Money only after it is converted with toJSON()', () => {
    const money = Money.from({ amount: '25.00', currency: 'BRL' });

    expect(canonicalJson({ money: money.toJSON() })).toBe(
      '{"money":{"amount":"25.00","currency":"BRL"}}',
    );
    expect(() => canonicalJson({ money })).toThrow(TypeError);
  });

  it.each([
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ['a bigint', 1n],
    ['a function', () => 1],
    ['a symbol', Symbol('s')],
    ['undefined at the top level', undefined],
    ['a Date', new Date(0)],
    ['a Map', new Map()],
    ['a Set', new Set()],
    ['a class instance', new (class Sample {})()],
    ['a boxed string', new String('a')],
    ['a nested non-finite number', { a: [1, Number.NaN] }],
    ['a nested Date', { at: new Date(0) }],
    ['a function-valued property', { toJSON: () => 'x' }],
    ['undefined inside an array', [1, undefined]],
    // biome-ignore lint/suspicious/noSparseArray: a sparse array is the case under test
    ['a hole in a sparse array', [1, , 2]],
  ])('rejects %s', (_case, value) => {
    expect(() => canonicalJson(value)).toThrow(TypeError);
  });

  it('rejects circular structures', () => {
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    const cyclicArray: unknown[] = [];
    cyclicArray.push(cyclicArray);

    expect(() => canonicalJson(cyclic)).toThrow(TypeError);
    expect(() => canonicalJson(cyclicArray)).toThrow(TypeError);
  });
});
