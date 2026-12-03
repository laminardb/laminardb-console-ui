/**
 * Internal operator names the engine derives from catalog objects. They appear
 * in the lineage graph and the vnode load report but are not catalog objects.
 */

/** laminar-core catalog::STAGE_MARKER: `<owner>$stage<n>` is a stage the planner split out of `owner`. */
const STAGE_MARKER = '$stage';
/** laminar-core mv::VIEW_RESULT_OPERATOR_SUFFIX: `<view>::view` holds a view's result slices. */
const VIEW_RESULT_SUFFIX = '::view';

export type OperatorRole = 'operator' | 'stage' | 'view result';

export interface OperatorIdentity {
  /** Catalog object that owns the operator's state. */
  owner: string;
  role: OperatorRole;
  /** 1-based stage index for an internal stage. */
  stageIndex?: string;
}

/** Mirrors catalog::stage_owner: owner and a non-empty all-digit index. */
export function describeOperator(name: string): OperatorIdentity {
  const marker = name.lastIndexOf(STAGE_MARKER);
  if (marker > 0) {
    const index = name.slice(marker + STAGE_MARKER.length);
    if (/^\d+$/.test(index)) return { owner: name.slice(0, marker), role: 'stage', stageIndex: index };
  }
  if (name.endsWith(VIEW_RESULT_SUFFIX) && name.length > VIEW_RESULT_SUFFIX.length) {
    return { owner: name.slice(0, -VIEW_RESULT_SUFFIX.length), role: 'view result' };
  }
  return { owner: name, role: 'operator' };
}

export function operatorLabel(name: string): string {
  const identity = describeOperator(name);
  if (identity.role === 'stage') return `${identity.owner} · internal stage ${identity.stageIndex}`;
  if (identity.role === 'view result') return `${identity.owner} · view result`;
  return name;
}
