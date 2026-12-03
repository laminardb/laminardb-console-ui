import { M, labeledValues, valueMatching } from './metrics';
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

export interface ConnectorFlag {
  label: string;
  isHealthy: boolean;
}

export interface ConnectorInstanceHealth {
  connector: InstanceConnector;
  direction: 'source' | 'sink';
  /** The source or sink name the series are labelled with. */
  relation: string;
  /** Messages handed to the pipeline, published, put or journaled. */
  messages: MetricCount;
  /** Work held open until a checkpoint is durable or the broker confirms. */
  pending: MetricCount | null;
  /** Nonzero redelivery, rejection and outcome counters. */
  incidents: MetricCount[];
  /** FIX session state; empty for queue connectors. */
  flags: ConnectorFlag[];
}

interface InstanceFamilies {
  connector: InstanceConnector;
  direction: 'source' | 'sink';
  messages: { name: string; label: string };
  pending?: { name: string; label: string };
  incidents: { name: string; label: string }[];
  flags?: (snap: MetricsSnapshot, labels: Record<string, string>) => ConnectorFlag[];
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
    flags: fixFlags,
  },
];

function byLabel(left: { label: string }, right: { label: string }): number {
  return left.label.localeCompare(right.label);
}

function fixFlags(snap: MetricsSnapshot, labels: Record<string, string>): ConnectorFlag[] {
  const flags: ConnectorFlag[] = [];
  const loggedOn = valueMatching(snap, M.fixSourceLoggedOn, labels);
  if (loggedOn !== undefined) flags.push(loggedOn === 1 ? { label: 'logged on', isHealthy: true } : { label: 'logged off', isHealthy: false });
  if (valueMatching(snap, M.fixSourceJournalPaused, labels) === 1) flags.push({ label: 'intake paused: journal full', isHealthy: false });
  if (valueMatching(snap, M.fixSourceFeedIncomplete, labels) === 1) flags.push({ label: 'feed incomplete after a sequence reset', isHealthy: false });
  return flags;
}

function count(snap: MetricsSnapshot, family: { name: string; label: string }, labels: Record<string, string>): MetricCount | null {
  const value = valueMatching(snap, family.name, labels);
  return value === undefined ? null : { label: family.label, count: value };
}


/** One row per labelled RabbitMQ, IBM MQ or FIX instance, ordered by connector, direction and name. */
export function connectorInstances(snap: MetricsSnapshot | null): ConnectorInstanceHealth[] {
  if (!snap) return [];
  return FAMILIES.flatMap((families) => labeledValues(snap, families.messages.name, families.direction)
    .sort(byLabel)
    .map(({ label: relation, value: messages }) => {
      const labels = { [families.direction]: relation };
      return {
        connector: families.connector,
        direction: families.direction,
        relation,
        messages: { label: families.messages.label, count: messages },
        pending: families.pending ? count(snap, families.pending, labels) : null,
        incidents: families.incidents
          .map((family) => count(snap, family, labels))
          .filter((incident): incident is MetricCount => incident !== null && incident.count > 0),
        flags: families.flags?.(snap, labels) ?? [],
      };
    }));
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
  return labeledValues(snap, M.fpmlDocumentsAccepted, 'source').sort(byLabel).map(({ label: source, value: accepted }) => ({
    source,
    accepted,
    rows: valueMatching(snap, M.fpmlRows, { source }) ?? 0,
    rejected: labeledValues(snap, M.fpmlDocumentsRejected, 'stage', { source })
      .filter((stage) => stage.value > 0)
      .map(({ label, value }) => ({ label, count: value })),
  }));
}
