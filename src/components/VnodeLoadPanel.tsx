import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertCircle, BarChart3, RefreshCw } from 'lucide-react';
import { api, errorText } from '../api';
import type { NodeInfo, VnodeLoadReport } from '../api';
import { formatBytes } from '../metrics';
import { operatorLabel } from '../operatorNames';
import { summarizeOperatorLoad } from '../vnodeLoad';

/** The report reads checkpoint manifests (up to 10 s), so it is polled less often than status. */
const REFRESH_INTERVAL_MS = 15_000;
/** Largest vnode at this multiple of the mean is flagged as skewed. */
const SKEW_WARNING_RATIO = 4;

/**
 * How each keyed operator's state spreads over vnodes: every participant's
 * committed frame bytes, and the answering node's live state.
 */
function skewCell(skew: number | null) {
  if (skew === null) return '—';
  const ratio = `${skew.toFixed(1)}×`;
  return skew >= SKEW_WARNING_RATIO ? <span className="badge badge-amber">{ratio}</span> : ratio;
}

export default function VnodeLoadPanel({ nodes }: { nodes: NodeInfo[] }) {
  const [report, setReport] = useState<VnodeLoadReport | null>(null);
  const [loadError, setLoadError] = useState('');
  const [loading, setLoading] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      setReport(await api.getClusterVnodeLoad());
      setLoadError('');
    } catch (error) {
      setLoadError(errorText(error, 'Could not read the vnode load report.'));
    } finally {
      setLoading(false);
    }
  }, []);

  // The next read is scheduled after the last one finishes, and skipped while the page is hidden.
  useEffect(() => {
    let timer: number | undefined;
    let isMounted = true;
    const poll = async () => {
      if (!document.hidden) await refresh();
      if (isMounted) timer = window.setTimeout(() => void poll(), REFRESH_INTERVAL_MS);
    };
    void poll();
    return () => {
      isMounted = false;
      window.clearTimeout(timer);
    };
  }, [refresh]);

  const summaries = useMemo(() => (report?.operators ?? []).map(summarizeOperatorLoad), [report]);
  const nodeName = (nodeId: string) => nodes.find((node) => node.id === nodeId)?.name ?? `node ${nodeId}`;

  return (
    <div className="glass-card section-stack">
      <div className="card-header">
        <div>
          <h2 style={{ fontSize: 15, margin: 0 }}>State across vnodes</h2>
          <p className="protocol-note">
            {report
              ? <>Committed frame bytes from every participant{report.committed ? ` at checkpoint ${report.committed.checkpoint_id} (epoch ${report.committed.epoch})` : ' (no committed checkpoint yet)'}; live state is {nodeName(report.node_id)}’s own{report.live_sample_age_ms !== null ? `, sampled ${report.live_sample_age_ms} ms ago` : ', not sampled yet'}.</>
              : 'Reads how keyed operator state spreads over vnodes.'}
          </p>
        </div>
        <button className="icon-button" type="button" onClick={() => void refresh()} disabled={loading} aria-label="Refresh vnode load" title="Refresh vnode load">
          {loading ? <RefreshCw size={15} className="animate-spin" aria-hidden="true" /> : <BarChart3 size={15} aria-hidden="true" />}
        </button>
      </div>

      {loadError && (
        <div className="notice notice-warning" role="status">
          <AlertCircle size={15} aria-hidden="true" />
          <span>Vnode load unavailable: {loadError}{report ? ' Showing the last report.' : ''}</span>
        </div>
      )}

      {report && summaries.length === 0 && (
        <p className="protocol-note">No keyed operator state yet: the report fills after the first live sample or committed checkpoint.</p>
      )}

      {summaries.length > 0 && (
        <div className="table-scroll" tabIndex={0} role="region" aria-label="State across vnodes">
          <table className="meta-table">
            <caption className="sr-only">Keyed operator state per vnode</caption>
            <thead>
              <tr>
                <th scope="col">Operator</th>
                <th scope="col">Vnodes</th>
                <th scope="col">Committed state</th>
                <th scope="col">Largest vnode</th>
                <th scope="col">Largest ÷ mean</th>
                <th scope="col">Live on this node</th>
                <th scope="col">Most input on this node</th>
              </tr>
            </thead>
            <tbody>
              {summaries.map((summary) => (
                <tr key={summary.operator}>
                  <td style={{ fontFamily: 'var(--font-mono)' }} title={summary.operator}>{operatorLabel(summary.operator)}</td>
                  <td className="numeric-cell">{summary.vnodeCount}</td>
                  <td className="numeric-cell">{formatBytes(Number(summary.committedBytes))}</td>
                  <td className="numeric-cell">{summary.largestVnode ? `#${summary.largestVnode.vnode} · ${formatBytes(Number(summary.largestVnode.committedBytes))}` : '—'}</td>
                  <td className="numeric-cell">{skewCell(summary.committedSkew)}</td>
                  <td className="numeric-cell">
                    {summary.liveVnodeCount === 0
                      ? '—'
                      : `${summary.liveVnodeCount} vnodes · ${summary.liveGroups} groups · ${formatBytes(Number(summary.liveStateBytes))}`}
                  </td>
                  <td className="numeric-cell">
                    {summary.hottestVnode ? `#${summary.hottestVnode.vnode} · ${summary.hottestVnode.appliedRows} rows · ${summary.hottestVnode.groups} groups` : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <ul className="guidance-list">
        <li>A vnode with a high input rate and few groups is a <strong>hot key</strong>: spread it with a salted two-stage aggregate.</li>
        <li>A vnode with many groups and bytes holds many warm keys: more owners do not split it, and placement does not move a vnode by load.</li>
        <li>A global aggregate or keyless window keeps all its state on vnode 0, and a global aggregate counts no applied rows. Input rows are counted since the operator was built on this node, so compare two reads for a rate.</li>
      </ul>
    </div>
  );
}
