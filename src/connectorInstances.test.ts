import { describe, expect, it } from 'vitest';
import { connectorInstances, fpmlDecodeHealth } from './connectorInstances';
import { parsePrometheusText } from './metrics';

// Series shapes from crates/laminar-connectors/src/{rabbitmq,ibmmq,fix,fpml}/metrics.rs:
// one constant `source` or `sink` label per instance under the laminardb registry.
const SCRAPE = `# TYPE laminardb_rabbitmq_source_messages_total counter
laminardb_rabbitmq_source_messages_total{instance="a",pipeline="p",source="orders"} 120
laminardb_rabbitmq_source_messages_total{instance="a",pipeline="p",source="audit"} 4
# TYPE laminardb_rabbitmq_source_unacked gauge
laminardb_rabbitmq_source_unacked{instance="a",pipeline="p",source="orders"} 7
laminardb_rabbitmq_source_unacked{instance="a",pipeline="p",source="audit"} 0
# TYPE laminardb_rabbitmq_source_redelivered_total counter
laminardb_rabbitmq_source_redelivered_total{instance="a",pipeline="p",source="orders"} 3
laminardb_rabbitmq_source_redelivered_total{instance="a",pipeline="p",source="audit"} 0
# TYPE laminardb_rabbitmq_source_rejected_total counter
laminardb_rabbitmq_source_rejected_total{instance="a",pipeline="p",source="orders"} 0
# TYPE laminardb_rabbitmq_sink_published_total counter
laminardb_rabbitmq_sink_published_total{instance="a",pipeline="p",sink="fills_out"} 50
# TYPE laminardb_rabbitmq_sink_pending_confirms gauge
laminardb_rabbitmq_sink_pending_confirms{instance="a",pipeline="p",sink="fills_out"} 2
# TYPE laminardb_rabbitmq_sink_ambiguous_total counter
laminardb_rabbitmq_sink_ambiguous_total{instance="a",pipeline="p",sink="fills_out"} 1
# TYPE laminardb_ibmmq_sink_put_total counter
laminardb_ibmmq_sink_put_total{instance="a",pipeline="p",sink="confirms"} 9
# TYPE laminardb_fix_source_messages_captured_total counter
laminardb_fix_source_messages_captured_total{instance="a",pipeline="p",source="fills"} 1000
# TYPE laminardb_fix_source_logged_on gauge
laminardb_fix_source_logged_on{instance="a",pipeline="p",source="fills"} 0
# TYPE laminardb_fix_source_journal_paused gauge
laminardb_fix_source_journal_paused{instance="a",pipeline="p",source="fills"} 1
# TYPE laminardb_fix_source_checkpoint_lag_records gauge
laminardb_fix_source_checkpoint_lag_records{instance="a",pipeline="p",source="fills"} 40
# TYPE laminardb_fpml_documents_accepted_total counter
laminardb_fpml_documents_accepted_total{instance="a",pipeline="p",source="rates"} 12
# TYPE laminardb_fpml_rows_total counter
laminardb_fpml_rows_total{instance="a",pipeline="p",source="rates"} 30
# TYPE laminardb_fpml_documents_rejected_total counter
laminardb_fpml_documents_rejected_total{instance="a",pipeline="p",source="rates",stage="schema"} 2
laminardb_fpml_documents_rejected_total{instance="a",pipeline="p",source="rates",stage="parse"} 0
`;

describe('per-instance connector health', () => {
  it('reads RabbitMQ, IBM MQ and FIX series by their source or sink label', () => {
    const rows = connectorInstances(parsePrometheusText(SCRAPE));
    expect(rows.map((row) => [row.connector, row.direction, row.relation])).toEqual([
      ['rabbitmq', 'source', 'audit'],
      ['rabbitmq', 'source', 'orders'],
      ['rabbitmq', 'sink', 'fills_out'],
      ['ibmmq', 'sink', 'confirms'],
      ['fix', 'source', 'fills'],
    ]);
    const orders = rows[1];
    expect(orders.messages).toEqual({ label: 'deliveries', count: 120 });
    expect(orders.pending).toEqual({ label: 'unacked until a durable checkpoint', count: 7 });
    expect(orders.incidents).toEqual([{ label: 'redelivered', count: 3 }]);
    expect(rows[0].incidents).toEqual([]);
    expect(rows[2].incidents).toEqual([{ label: 'unknown outcome', count: 1 }]);
    expect(rows[3].pending).toBeNull();
    expect(rows[4].flags).toEqual([
      { label: 'logged off', isHealthy: false },
      { label: 'intake paused: journal full', isHealthy: false },
    ]);
    expect(rows[4].pending?.count).toBe(40);
  });

  it('reports FpML rejections by decoding stage and nothing without a scrape', () => {
    expect(fpmlDecodeHealth(parsePrometheusText(SCRAPE))).toEqual([
      { source: 'rates', accepted: 12, rows: 30, rejected: [{ label: 'schema', count: 2 }] },
    ]);
    expect(connectorInstances(null)).toEqual([]);
    expect(fpmlDecodeHealth(null)).toEqual([]);
  });
});
