import { describe, expect, it } from 'vitest';
import {
  dataFrameRowKeys, isClusterSubscriptionDataFrame, isClusterViewDataFrame, normalizeU64Input,
  parseSubscriptionFrame, SubscriptionProtocolError, ViewRowFold,
} from './subscription';
import type { SubscriptionDataFrame } from './subscription';

const ENGINE_SHA = '37dec28ffce997b159000a8aaf0a684251cf78a1';
const GENERATION = 'ab'.repeat(32);

describe(`LaminarDB WebSocket fixtures at ${ENGINE_SHA}`, () => {
  it('parses the exact data frame and produces replay-stable row keys', () => {
    const frame = parseSubscriptionFrame(JSON.stringify({
      type: 'data',
      subscription_id: 'orders',
      data: [{ id: '9007199254740993' }, { id: '2' }],
      sequence: '0',
      log_sequence: '18446744073709551614',
      row_offset: '7',
      row_count: '2',
    }));
    expect(frame.type).toBe('data');
    if (frame.type !== 'data') throw new Error('fixture did not produce data');
    expect(dataFrameRowKeys(frame)).toEqual([
      '18446744073709551614:7',
      '18446744073709551614:8',
    ]);
  });

  it('uses durable cluster frame identity for replay deduplication', () => {
    const frame = parseSubscriptionFrame(JSON.stringify({
      type: 'data',
      subscription_id: 'positions',
      data: [{ account_id: '7' }, { account_id: '9' }],
      sequence: '4',
      log_sequence: '15',
      row_offset: '2',
      row_count: '2',
      stream_generation: GENERATION,
      partition: '3',
      partition_sequence: '9',
      committed_epoch: '12',
    }));
    expect(frame).toMatchObject({
      stream_generation: GENERATION,
      partition: '3',
      partition_sequence: '9',
      committed_epoch: '12',
    });
    expect(frame.type).toBe('data');
    if (frame.type !== 'data') throw new Error('fixture did not produce data');
    expect(dataFrameRowKeys(frame)).toEqual([
      `${GENERATION}:3:9:2`,
      `${GENERATION}:3:9:3`,
    ]);
  });

  it.each([
    {
      type: 'progress', subscription_id: 'orders', epoch: '8', checkpoint_id: '3',
      log_sequence: '20', through_log_sequence: '19', sequence: '1', stream_generation: GENERATION,
    },
    {
      type: 'gap', subscription_id: 'orders', code: 'subscription_lagged',
      message: 'receiver lagged', skipped_messages: '4', sequence: '2',
    },
    {
      type: 'error', subscription_id: 'orders', code: 'subscription_failed',
      message: 'portal closed', sequence: '3',
    },
  ])('parses the $type server frame', (fixture) => {
    expect(parseSubscriptionFrame(JSON.stringify(fixture))).toMatchObject(fixture);
  });

  it('rejects invented legacy frames and inconsistent row counts', () => {
    expect(() => parseSubscriptionFrame('{"type":"ping"}')).toThrow(SubscriptionProtocolError);
    expect(() => parseSubscriptionFrame(JSON.stringify({
      type: 'data', subscription_id: 'orders', data: [{}], sequence: '0',
      log_sequence: '1', row_offset: '0', row_count: '2',
    }))).toThrow(/row_count/);
  });

  it('rejects partial or malformed cluster metadata', () => {
    const base = {
      type: 'data', subscription_id: 'positions', data: [{}], sequence: '0',
      log_sequence: '1', row_offset: '0', row_count: '1',
    };
    expect(() => parseSubscriptionFrame(JSON.stringify({
      ...base, stream_generation: GENERATION, partition: '3',
    }))).toThrow(/all four identity fields/);
    expect(() => parseSubscriptionFrame(JSON.stringify({
      ...base,
      stream_generation: GENERATION.toUpperCase(),
      partition: '3', partition_sequence: '9', committed_epoch: '12',
    }))).toThrow(/lowercase SHA-256/);
    expect(() => parseSubscriptionFrame(JSON.stringify({
      ...base,
      stream_generation: GENERATION,
      partition: '65536', partition_sequence: '9', committed_epoch: '12',
    }))).toThrow(/decimal u16/);
  });

  it('parses cluster view rows with committed_epoch and a boolean snapshot flag', () => {
    const base = {
      type: 'data', subscription_id: 'positions', data: [{ account: 'a', qty: '3' }], sequence: '0',
      log_sequence: '0', row_offset: '0', row_count: '1',
    };
    const snapshot = parseSubscriptionFrame(JSON.stringify({ ...base, committed_epoch: '12', snapshot: true }));
    if (snapshot.type !== 'data') throw new Error('fixture did not produce data');
    expect(isClusterViewDataFrame(snapshot)).toBe(true);
    expect(isClusterSubscriptionDataFrame(snapshot)).toBe(false);
    expect(snapshot).toMatchObject({ committed_epoch: '12', snapshot: true });
    expect(snapshot).not.toHaveProperty('stream_generation');

    expect(() => parseSubscriptionFrame(JSON.stringify({ ...base, committed_epoch: '12', snapshot: 'true' })))
      .toThrow(/snapshot must be a boolean/);
    expect(() => parseSubscriptionFrame(JSON.stringify({ ...base, snapshot: false })))
      .toThrow(/committed_epoch/);
    expect(() => parseSubscriptionFrame(JSON.stringify({
      ...base, committed_epoch: '12', snapshot: false, stream_generation: GENERATION, partition: '1', partition_sequence: '1',
    }))).toThrow(/must not carry stream partition identity/);
    // View progress frames carry no stream_generation.
    expect(parseSubscriptionFrame(JSON.stringify({
      type: 'progress', subscription_id: 'positions', epoch: '12', checkpoint_id: '12',
      log_sequence: '1', through_log_sequence: '1', sequence: '1',
    }))).not.toHaveProperty('stream_generation');
  });

  it('folds a changelog view whose snapshot and first change share a log position', () => {
    // Captured from a 0.45.0 single-node server: a keyed aggregate view.
    const frames = [
      '{"type":"data","subscription_id":"tick_buckets","data":[{"bucket":"1","n":"1027","__weight":"1"},{"bucket":"0","n":"1028","__weight":"1"},{"bucket":"2","n":"1027","__weight":"1"}],"sequence":"0","log_sequence":"37","row_offset":"0","row_count":"3"}',
      '{"type":"data","subscription_id":"tick_buckets","data":[{"bucket":"1","n":"1027","__weight":"-1"},{"bucket":"1","n":"1028","__weight":"1"}],"sequence":"1","log_sequence":"37","row_offset":"0","row_count":"2"}',
      '{"type":"data","subscription_id":"tick_buckets","data":[{"bucket":"2","n":"1027","__weight":"-1"},{"bucket":"2","n":"1028","__weight":"1"}],"sequence":"2","log_sequence":"38","row_offset":"0","row_count":"2"}',
    ].map((raw) => parseSubscriptionFrame(raw) as SubscriptionDataFrame);
    // Seen-key deduplication would drop the first change: both frames start at 37:0.
    expect(dataFrameRowKeys(frames[0])[0]).toBe(dataFrameRowKeys(frames[1])[0]);

    const fold = new ViewRowFold(100);
    frames.forEach((frame) => fold.apply(frame.data));
    expect(fold.tail(100).map((row) => [row.value, row.weight])).toEqual([
      [{ bucket: '0', n: '1028' }, 1n],
      [{ bucket: '1', n: '1028' }, 1n],
      [{ bucket: '2', n: '1028' }, 1n],
    ]);
  });

  it('counts append-only view rows and bounds the fold', () => {
    const fold = new ViewRowFold(2);
    fold.apply([{ seq: '3137', value: 'v3137' }, { seq: '3137', value: 'v3137' }]);
    expect(fold.tail(2)).toEqual([{ key: expect.any(String), value: { seq: '3137', value: 'v3137' }, weight: 2n }]);
    fold.apply([{ seq: '3138', value: 'v3138' }, { seq: '3139', value: 'v3139' }]);
    expect(fold.evicted).toBe(1);
    expect(fold.tail(2).map((row) => row.value.seq)).toEqual(['3138', '3139']);
    expect(fold.tail(1).map((row) => row.value.seq)).toEqual(['3139']);
    expect(() => fold.apply([{ seq: '1', __weight: 'x' }])).toThrow(/__weight/);
  });

  it('normalizes AS OF epoch input within the Rust u64 range', () => {
    expect(normalizeU64Input(' 00042 ')).toBe('42');
    expect(normalizeU64Input('')).toBeUndefined();
    expect(() => normalizeU64Input('18446744073709551616')).toThrow(/u64 range/);
    expect(() => normalizeU64Input('-1')).toThrow(/unsigned integer/);
  });
});
