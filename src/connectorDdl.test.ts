import { describe, expect, it } from 'vitest';
import { MODE_KEYS, TARGET_KEYS, isChangeFeedSource, parseConnectorDdl } from './connectorDdl';

describe('stored connector DDL parsing', () => {
  it('reads quoted connector names, options and FORMAT without credentials', () => {
    const ddl = parseConnectorDdl(`CREATE SOURCE orders (
      id BIGINT NOT NULL, status VARCHAR, PRIMARY KEY (id)
    ) FROM "postgres-cdc" (
      'host' = 'pg', 'password' = '\${PG_PASSWORD}', 'table' = 'public.orders',
      'output.mode' = 'changelog', 'snapshot.mode' = 'initial'
    );`, 'source');
    expect(ddl).toEqual({
      connector: 'postgres-cdc',
      options: { host: 'pg', table: 'public.orders', 'output.mode': 'changelog', 'snapshot.mode': 'initial' },
    });
    expect(ddl && isChangeFeedSource(ddl)).toBe(true);
  });

  it('reads the INTO connector of a sink, not its FROM input', () => {
    expect(parseConnectorDdl(
      "CREATE SINK out FROM totals INTO KAFKA ('topic' = 'totals', 'commit.topic' = 'totals-commits') FORMAT JSON;",
      'sink',
    )).toEqual({ connector: 'kafka', options: { topic: 'totals', 'commit.topic': 'totals-commits' }, format: 'JSON' });
  });

  it('surfaces the queue identity and the options that decide 0.45 cluster admission', () => {
    const ibmmq = parseConnectorDdl(`CREATE SOURCE fills (value BYTEA) FROM IBMMQ (
      'queue.manager' = 'QM1', 'queue' = 'FILLS', 'password' = '\${MQ_PASSWORD}'
    ) FORMAT RAW;`, 'source');
    const nats = parseConnectorDdl(`CREATE SOURCE ticks (id BIGINT) FROM NATS (
      'stream' = 'TICKS', 'consumer.mode' = 'replay', 'splits' = '4'
    ) FORMAT JSON;`, 'source');
    const target = (options: Record<string, string>) => TARGET_KEYS.map((key) => options[key]).filter(Boolean);
    const modes = (options: Record<string, string>) => MODE_KEYS.filter((key) => options[key] !== undefined);
    expect(ibmmq && target(ibmmq.options)).toEqual(['FILLS', 'QM1']);
    expect(nats && target(nats.options)).toEqual(['TICKS']);
    expect(nats && modes(nats.options)).toEqual(['consumer.mode', 'splits']);
  });

  it('treats Delta sources as change feeds unless they read a snapshot', () => {
    const changes = parseConnectorDdl(`CREATE SOURCE d FROM "delta-lake" ('table.path' = 's3://lake/t')`, 'source');
    const snapshot = parseConnectorDdl(`CREATE SOURCE d FROM "delta-lake" ('table.path' = 's3://lake/t', 'read.mode' = 'snapshot')`, 'source');
    expect(changes && isChangeFeedSource(changes)).toBe(true);
    expect(snapshot && isChangeFeedSource(snapshot)).toBe(false);
    expect(parseConnectorDdl('CREATE SOURCE plain (id BIGINT)', 'source')).toBeNull();
  });
});
