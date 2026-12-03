import { describe, expect, it } from 'vitest';
import {
  buildRelationSql, connectorIdentifier, connectorNotes, editableConfigKeys, sinkFormatOptions, EMIT_OPTIONS, isNativeProtocol,
  PERIODIC_EMIT_VALUE, sourceColumnPolicy, sourceFormatOptions, sqlStringLiteral, validateKeyColumns, validateRelationName,
  validateViewFreshness, validateViewRetention,
} from './catalogMeta';
import type { ConnectorInfo, SchemaCapabilities } from './api';

const NATIVE: SchemaCapabilities = {
  discovery: 'metadata', metadata_formats: [], built_in_formats: [],
  query_derived: false, bounded_sampling: false, preparation: 'none',
};

const ENGINE_SHA = '37dec28ffce997b159000a8aaf0a684251cf78a1';

describe(`LaminarDB DDL fixtures at ${ENGINE_SHA}`, () => {
  it('builds current source grammar and escapes option literals', () => {
    expect(buildRelationSql({
      kind: 'source',
      name: 'orders',
      connector: 'kafka',
      config: { topic: "customer's-orders", empty: '' },
      format: 'JSON',
      sourceColumns: 'id BIGINT, ts TIMESTAMP,',
      watermarkColumn: 'ts',
      watermarkAmount: '5',
      watermarkUnit: 'SECOND',
    })).toBe(`CREATE SOURCE orders (
  id BIGINT, ts TIMESTAMP,
  WATERMARK FOR ts AS ts - INTERVAL '5' SECOND
)
FROM KAFKA (
  'topic' = 'customer''s-orders'
)
FORMAT JSON;`);
  });

  it('builds sink and stream grammar without obsolete trailing connector WITH', () => {
    expect(buildRelationSql({
      kind: 'sink', name: 'archive', connector: 'delta-lake', sinkInput: 'orders',
      config: { path: 's3://bucket/table' }, format: 'AVRO',
    })).toBe(`CREATE SINK archive
FROM orders
INTO "delta-lake" (
  'path' = 's3://bucket/table'
)
FORMAT AVRO;`);

    expect(buildRelationSql({
      kind: 'stream', name: 'totals', selectSql: 'SELECT COUNT(*) FROM orders',
      emitClause: PERIODIC_EMIT_VALUE, emitEveryAmount: '30', emitEveryUnit: 'SECOND',
      retainHistory: '64mb',
    })).toBe(`CREATE STREAM totals AS
SELECT COUNT(*) FROM orders
EMIT EVERY INTERVAL '30' SECOND
WITH ('retain_history' = '64mb');`);
  });

  it('builds materialized-view retention and freshness options', () => {
    expect(buildRelationSql({
      kind: 'mv', name: 'minute_volume', selectSql: 'SELECT symbol, qty FROM trades',
      viewRetention: '6 hours', viewFreshness: '10 seconds',
    })).toBe(`CREATE MATERIALIZED VIEW minute_volume AS
SELECT symbol, qty FROM trades
WITH (retention = '6 hours', freshness = '10 seconds');`);
    expect(buildRelationSql({ kind: 'mv', name: 'v', selectSql: 'SELECT 1', viewRetention: ' ' }))
      .toBe('CREATE MATERIALIZED VIEW v AS\nSELECT 1;');

    for (const accepted of ['', '1 hour', '30 MINUTES', '10000 rows', '1 row', 'UNBOUNDED', '90', '500 ms']) {
      expect(validateViewRetention(accepted)).toBeNull();
    }
    for (const rejected of ['0 rows', '0 seconds', '1 fortnight', 'forever', '1 hour later']) {
      expect(validateViewRetention(rejected)).toMatch(/must be an interval/);
    }
    expect(validateViewFreshness('500 milliseconds')).toBeNull();
    expect(validateViewFreshness('10 rows')).toMatch(/nonzero interval/);
    expect(validateViewFreshness('0 seconds')).toMatch(/nonzero interval/);
  });

  it('covers every current EmitClause variant and accepts valid laminar-prefixed plain names', () => {
    expect(EMIT_OPTIONS.map((option) => option.value)).toEqual([
      '', 'EMIT ON UPDATE', 'EMIT CHANGES', 'EMIT FINAL', 'EMIT AFTER WATERMARK',
      'EMIT ON WINDOW CLOSE', 'EMIT EVERY',
    ]);
    expect(validateRelationName('laminar_events')).toBeNull();
    expect(validateRelationName('laminar.models')).toMatch(/plain SQL identifier/);
    expect(sqlStringLiteral("a'b")).toBe("'a''b'");
  });

  it('quotes hyphenated connector types because the engine only lowercases them', () => {
    expect(connectorIdentifier('kafka')).toBe('KAFKA');
    expect(connectorIdentifier('postgres-cdc')).toBe('"postgres-cdc"');
    expect(connectorIdentifier('mongodb-cdc')).toBe('"mongodb-cdc"');
    expect(buildRelationSql({
      kind: 'source',
      name: 'orders',
      connector: 'postgres-cdc',
      config: {
        host: 'pg', database: 'shop', publication: 'orders_pub', 'slot.name': 'laminar_orders',
        table: 'public.orders', 'laminar.source.name': 'spoofed', format: 'json',
      },
      sourceColumns: 'id BIGINT NOT NULL, status VARCHAR',
      primaryKey: 'id',
    })).toBe(`CREATE SOURCE orders (
  id BIGINT NOT NULL, status VARCHAR,
  PRIMARY KEY (id)
)
FROM "postgres-cdc" (
  'host' = 'pg',
  'database' = 'shop',
  'publication' = 'orders_pub',
  'slot.name' = 'laminar_orders',
  'table' = 'public.orders'
);`);
  });

  it('derives FORMAT and column rules from schema capabilities', () => {
    expect(isNativeProtocol(NATIVE)).toBe(true);
    expect(isNativeProtocol({ ...NATIVE, metadata_formats: ['AVRO'] })).toBe(false);
    expect(isNativeProtocol({ ...NATIVE, discovery: 'built_in' })).toBe(true);
    expect(isNativeProtocol(null)).toBe(false);
    // Shapes reported by live 0.32 and 0.45 servers' /api/v1/connectors (unchanged).
    const kafka = { ...NATIVE, metadata_formats: ['avro'], built_in_formats: ['raw', 'bytes'] };
    const nats = { ...NATIVE, discovery: 'explicit' as const, built_in_formats: ['raw', 'bytes'] };
    const files = { ...NATIVE, metadata_formats: ['parquet', 'arrow_ipc', 'arrow'], built_in_formats: ['text', 'txt'], bounded_sampling: true };
    expect(sourceColumnPolicy('generator', { ...NATIVE, discovery: 'built_in' })).toBe('optional');
    expect(sourceColumnPolicy('mongodb-cdc', NATIVE)).toBe('optional');
    expect(sourceColumnPolicy('postgres-cdc', NATIVE)).toBe('required');
    expect(sourceColumnPolicy('kafka', kafka, 'JSON')).toBe('required');
    expect(sourceColumnPolicy('kafka', kafka, 'AVRO')).toBe('optional');
    expect(sourceColumnPolicy('kafka', kafka, 'RAW')).toBe('optional');
    expect(sourceColumnPolicy('nats', nats, 'JSON')).toBe('required');
    expect(sourceColumnPolicy('nats', nats, 'RAW')).toBe('optional');
    expect(sourceColumnPolicy('files', files, 'PARQUET')).toBe('optional');
    expect(sourceColumnPolicy('files', files, 'CSV')).toBe('sampling');
    expect(sourceColumnPolicy('custom', null)).toBe('unknown');
    expect(sourceFormatOptions(files, 'files')).toEqual(['', 'JSON', 'CSV', 'RAW', 'DEBEZIUM', 'AVRO', 'PARQUET', 'ARROW_IPC', 'ARROW', 'TEXT', 'TXT']);
    // RabbitMQ/IBM MQ sources: SchemaCapabilities::declared(false) plus raw/bytes (and fpml with that feature).
    const rabbitmq = { ...NATIVE, discovery: 'explicit' as const, built_in_formats: ['raw', 'bytes', 'fpml'] };
    expect(sourceFormatOptions(rabbitmq, 'rabbitmq')).toEqual(['', 'JSON', 'CSV', 'RAW', 'BYTES', 'FPML']);
    expect(sourceColumnPolicy('rabbitmq', rabbitmq, 'FPML')).toBe('optional');
    expect(sourceColumnPolicy('rabbitmq', rabbitmq, 'JSON')).toBe('required');
    expect(sinkFormatOptions('ibmmq')).toEqual(['', 'JSON', 'CSV', 'RAW']);
    expect(sinkFormatOptions('kafka')).toContain('AVRO');
    // FIX: SchemaCapabilities::declared(false); its DDL takes no FORMAT clause and declares columns.
    const fix = { ...NATIVE, discovery: 'explicit' as const };
    expect(isNativeProtocol(fix)).toBe(false);
    expect(sourceColumnPolicy('fix', fix)).toBe('required');
    expect(validateKeyColumns('_id, shard')).toBeNull();
    expect(validateKeyColumns('a b')).toMatch(/comma-separated/);
  });

  it('states cluster admission per the delivery matrix instead of the retired singleton rejection', () => {
    const text = (name: string, kind: 'source' | 'sink') => connectorNotes(name, kind).map((note) => note.text).join(' ');
    for (const cdc of ['postgres-cdc', 'mongodb-cdc', 'delta-lake']) {
      expect(text(cdc, 'source')).toMatch(/one node at a time/);
      expect(text(cdc, 'source')).not.toMatch(/cluster admission rejects/);
    }
    expect(text('mongodb-cdc', 'source')).toMatch(/snapshot\.mode=never/);
    expect(text('kafka', 'sink')).toMatch(/partition\.count/);
    expect(text('kafka', 'sink')).not.toMatch(/stays at-least-once/);
    expect(text('files', 'source')).toMatch(/splits = n/);
    expect(text('iceberg', 'source')).toMatch(/read\.splits/);
    expect(text('nats', 'source')).toMatch(/consumer\.mode = 'replay'/);
    expect(text('rabbitmq', 'source')).toMatch(/one node at a time/);
    expect(text('ibmmq', 'source')).toMatch(/queue\.manager/);
    expect(text('fix', 'source')).toMatch(/cluster mode rejects it/);
    expect(text('websocket', 'sink')).toMatch(/cluster mode rejects it/);
    expect(connectorNotes('RABBITMQ', 'sink')).toHaveLength(1);
  });

  it('never offers runtime-owned options even when a connector advertises them', () => {
    const iceberg: ConnectorInfo = {
      name: 'iceberg', display_name: 'Iceberg', version: '0.32.0', is_source: false, is_sink: true,
      schema_capabilities: null,
      config_keys: [
        { key: 'catalog.uri', description: '', required: true, default: null },
        { key: 'delivery.guarantee', description: '', required: false, default: 'at_least_once' },
        { key: 'format', description: '', required: false, default: 'parquet' },
      ],
    };
    expect(editableConfigKeys('sink', iceberg).map((key) => key.key)).toEqual(['catalog.uri']);
  });
});
