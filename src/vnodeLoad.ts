import type { OperatorVnodeLoad } from './api';

/** One keyed operator's state spread, derived from GET /api/v1/cluster/vnodes/load. */
export interface OperatorLoadSummary {
  operator: string;
  /** Vnodes with live state on the answering node or a committed frame. */
  vnodeCount: number;
  /** Committed frame bytes across every participant and vnode. */
  committedBytes: bigint;
  largestVnode: { vnode: number; committedBytes: bigint } | null;
  /** Largest vnode's committed bytes over the mean of vnodes with frames; null without frames. */
  committedSkew: number | null;
  /** Vnodes whose state the answering node holds live. */
  liveVnodeCount: number;
  liveGroups: bigint;
  liveStateBytes: bigint;
  /** Vnode with the most applied input rows on the answering node. */
  hottestVnode: { vnode: number; appliedRows: bigint; groups: bigint } | null;
}

export function summarizeOperatorLoad(load: OperatorVnodeLoad): OperatorLoadSummary {
  let committedBytes = 0n;
  let framedVnodes = 0;
  let largestVnode: OperatorLoadSummary['largestVnode'] = null;
  let liveVnodeCount = 0;
  let liveGroups = 0n;
  let liveStateBytes = 0n;
  let hottestVnode: OperatorLoadSummary['hottestVnode'] = null;

  for (const entry of load.vnodes) {
    if (entry.committed_frames.length > 0) {
      const vnodeBytes = entry.committed_frames.reduce((total, frame) => total + BigInt(frame.frame_bytes), 0n);
      committedBytes += vnodeBytes;
      framedVnodes += 1;
      if (!largestVnode || vnodeBytes > largestVnode.committedBytes) largestVnode = { vnode: entry.vnode, committedBytes: vnodeBytes };
    }
    if (entry.live) {
      liveVnodeCount += 1;
      liveGroups += BigInt(entry.live.groups);
      liveStateBytes += BigInt(entry.live.state_bytes);
      const appliedRows = BigInt(entry.live.applied_rows);
      if (appliedRows > 0n && (!hottestVnode || appliedRows > hottestVnode.appliedRows)) {
        hottestVnode = { vnode: entry.vnode, appliedRows, groups: BigInt(entry.live.groups) };
      }
    }
  }

  const committedSkew = largestVnode && committedBytes > 0n
    ? Number(largestVnode.committedBytes) / (Number(committedBytes) / framedVnodes)
    : null;
  return {
    operator: load.operator,
    vnodeCount: load.vnodes.length,
    committedBytes,
    largestVnode,
    committedSkew,
    liveVnodeCount,
    liveGroups,
    liveStateBytes,
    hottestVnode,
  };
}
