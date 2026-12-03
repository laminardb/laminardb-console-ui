import { M, samples, valueMatching } from './metrics';
import type { MetricsSnapshot } from './metrics';

/**
 * RabbitMQ, IBM MQ and FIX register one series per connector instance,
 * labelled with the relation name (`source` or `sink`), unlike the older
 * process-wide connector families. FpML decoding is labelled by the source
 * that reads FORMAT FPML.
 */
export type InstanceConnector = 'rabbitmq' | 'ibmmq' | 'fix';

export interface MetricCount {
  label: string;
  count: number;
}

export interface ConnectorInstanceHealth {
  connector: InstanceConnector;
  direction: 'source' | 'sink';
  /** The source or sink name the series are labelled with. */
  relation: string;
  /** Messages handed to the pipeline, published, put or journaled. */
  messages: MetricCount | null;
  /** Work held open until a checkpoint is durable or the broker confirms. */
  pending: MetricCount | null;
  /** Nonzero redelivery, rejection and outcome counters. */
  incidents: MetricCount[];
  /** FIX session state; empty for queue connectors. */
  flags: string[];
}

interface InstanceFamilies {
  connector: InstanceConnector;
  direction: 'source' | 'sink';
  messages: { name: string; label: string };
  pending?: { name: string; label: string };
  incidents: { name: string; label: string }[];
}

const FAMILIES: readonly InstanceFamilies[] = [
  {
    connector: 'rabbitmq',
    direction: 'source',
    messages: { name: M.rabbitmqSourceMessages, label: 'deliveries' },
    pending: { name: M.rabbitmqSourceUnacked, label: 'unacked until a durable checkpoint' },
    incidents: [
      { name: M.rabbitmqSourceRedelivered, label: 'redelivered' },
      { name: M.rabbitmqSourceRejected, label: 'rejected (decode error)' },
    ],
  },
  {
    connector: 'rabbitmq',
    direction: 'sink',
    messages: { name: M.rabbitmqSinkPublished, label: 'published' },
    pending: { name: M.rabbitmqSinkPendingConfirms, label: 'awaiting a broker confirm' },
    incidents: [
      { name: M.rabbitmqSinkNacked, label: 'nacked' },
      { name: M.rabbitmqSinkReturned, label: 'returned unroutable' },
      { name: M.rabbitmqSinkAmbiguous, label: 'unknown outcome' },
    ],
  },
  {
    connector: 'ibmmq',
    direction: 'source',
    messages: { name: M.ibmmqSourceMessages, label: 'got under syncpoint' },
    pending: { name: M.ibmmqSourceUncommitted, label: 'in the open unit of work' },
    incidents: [
      { name: M.ibmmqSourceRedelivered, label: 'backed out before' },
      { name: M.ibmmqSourceBackoutMoves, label: 'moved to the backout queue' },
    ],
  },
  {
    connector: 'ibmmq',
    direction: 'sink',
    messages: { name: M.ibmmqSinkPut, label: 'put under syncpoint' },
    incidents: [
      { name: M.ibmmqSinkBackouts, label: 'units of work backed out' },
      { name: M.ibmmqSinkAmbiguous, label: 'commits with unknown outcome' },
    ],
  },
  {
    connector: 'fix',
    direction: 'source',
    messages: { name: M.fixSourceMessagesCaptured, label: 'journaled' },
    pending: { name: M.fixSourceCheckpointLagRecords, label: 'journal records after the last checkpoint' },
    incidents: [
      { name: M.fixSourceDuplicateConflicts, label: 'conflicting retransmissions' },
      { name: M.fixSourceProjectionErrors, label: 'projection errors' },
    ],
  },
];

function count(snap: MetricsSnapshot, family: { name: string; label: string }, labels: Record<string, string>): MetricCount | null {
  const value = valueMatching(snap, family.name, labels);
  return value === undefined ? null : { label: family.label, count: value };
}

function fixFlags(snap: MetricsSnapshot, labels: Record<string, string>): string[] {
  const flags: string[] = [];
  const loggedOn = valueMatching(snap, M.fixSourceLoggedOn, labels);
  if (loggedOn !== undefined) flags.push(loggedOn === 1 ? 'logged on' : 'logged off');
  if (valueMatching(snap, M.fixSourceJournalPaused, labels) === 1) flags.push('intake paused: journal full');
  if (valueMatching(snap, M.fixSourceFeedIncomplete, labels) === 1) flags.push('feed incomplete after a sequence reset');
  return flags;
}

/** One row per labelled RabbitMQ, IBM MQ or FIX instance, ordered by connector, direction and name. */
export function connectorInstances(snap: MetricsSnapshot | null): ConnectorInstanceHealth[] {
  if (!snap) return [];
  const rows: ConnectorInstanceHealth[] = [];
  for (const families of FAMILIES) {
    const names = new Set(
      samples(snap, families.messages.name)
        .map((sample) => sample.labels[families.direction])
        .filter((relation): relation is string => relation !== undefined),
    );
    for (const relation of [...names].sort()) {
      const labels = { [families.direction]: relation };
      rows.push({
        connector: families.connector,
        direction: families.direction,
        relation,
        messages: count(snap, families.messages, labels),
        pending: families.pending ? count(snap, families.pending, labels) : null,
        incidents: families.incidents
          .map((family) => count(snap, family, labels))
          .filter((incident): incident is MetricCount => incident !== null && incident.count > 0),
        flags: families.connector === 'fix' ? fixFlags(snap, labels) : [],
      });
    }
  }
  return rows;
}

export interface FpmlDecodeHealth {
  source: string;
  accepted: number;
  rows: number;
  /** Rejections by decoding stage, nonzero only. */
  rejected: MetricCount[];
}

/** FpML decoding per source that reads FORMAT FPML. */
export function fpmlDecodeHealth(snap: MetricsSnapshot | null): FpmlDecodeHealth[] {
  if (!snap) return [];
  const sources = new Set(
    samples(snap, M.fpmlDocumentsAccepted)
      .map((sample) => sample.labels.source)
      .filter((source): source is string => source !== undefined),
  );
  return [...sources].sort().map((source) => ({
    source,
    accepted: valueMatching(snap, M.fpmlDocumentsAccepted, { source }) ?? 0,
    rows: valueMatching(snap, M.fpmlRows, { source }) ?? 0,
    rejected: samples(snap, M.fpmlDocumentsRejected)
      .filter((sample) => sample.labels.source === source && sample.value > 0)
      .map((sample) => ({ label: sample.labels.stage ?? 'unknown stage', count: sample.value })),
  }));
}
