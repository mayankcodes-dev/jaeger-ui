// Copyright (c) 2026 The Jaeger Authors.
// SPDX-License-Identifier: Apache-2.0

import type { TVertexKey } from '@jaegertracing/plexus/lib/types';

import type { TMergedServiceNodeVertex } from './mergedServiceNodeGraph';
import { timingSpanOf, type IServiceNode } from '../../../model/service-hops/service-nodes';
import type { TDenseSpanMembers } from '../../../model/trace-dag/types';
import type TDagPlexusVertex from '../../../model/trace-dag/types/TDagPlexusVertex';
import type { IOtelSpan } from '../../../types/otel';
import { microsToNanos } from '../../../utils/date';

// The values that order two nodes of the graph: the start time, then the depth, then the span ID. The
// depth puts a service node before one that it calls at the same instant.
export type TCallOrderSortKey = {
  // Nanoseconds since the Unix epoch.
  startTime: bigint;
  depth: number;
  spanID: string;
};

function compareSortKeys(a: TCallOrderSortKey, b: TCallOrderSortKey): number {
  if (a.startTime !== b.startTime) return a.startTime < b.startTime ? -1 : 1;
  if (a.depth !== b.depth) return a.depth - b.depth;
  return Number(a.spanID > b.spanID) - Number(a.spanID < b.spanID);
}

function firstSortKey(sortKeys: TCallOrderSortKey[]): TCallOrderSortKey {
  return sortKeys.reduce((first, sortKey) => (compareSortKeys(sortKey, first) < 0 ? sortKey : first));
}

type TStartTimeOf = (span: IOtelSpan) => bigint;

// inheritedStartTimes returns a start time for each span that was received without one, which has 0n in
// startTimeUnixNano. The span gets the nanoseconds of its nearest ancestor that has them, so that it sorts
// after its caller. The startTime that the loader copies from the parent has only microseconds and can
// therefore be before the start of the parent. When no ancestor has a start time, the span gets the startTime
// that the loader gave to its root.
function inheritedStartTimes(spans: ReadonlyArray<IOtelSpan>): Map<IOtelSpan, bigint> {
  const startTimes = new Map<IOtelSpan, bigint>();
  // trace.spans lists a span after its parent, so the start time of the parent is known.
  for (const span of spans) {
    if (span.startTimeUnixNano !== 0n) continue;
    const { parentSpan } = span;
    startTimes.set(
      span,
      parentSpan ? parentSpan.startTimeUnixNano || startTimes.get(parentSpan)! : microsToNanos(span.startTime)
    );
  }
  return startTimes;
}

// startTimeReader returns the function that gives the start time of a span of a trace to the sort keys.
// `spans` is the list of all spans of the trace, which is read only when a span has no start time of its own.
export function startTimeReader(spans: ReadonlyArray<IOtelSpan>): TStartTimeOf {
  let startTimes: Map<IOtelSpan, bigint> | undefined;
  return span => span.startTimeUnixNano || (startTimes ??= inheritedStartTimes(spans)).get(span)!;
}

// The sort key is made once for each span, because a span of a legacy trace converts its start time on
// every access.
function spanSortKey(span: IOtelSpan, depth: number, startTimeOf: TStartTimeOf): TCallOrderSortKey {
  return { startTime: startTimeOf(span), depth, spanID: span.spanID };
}

// callOrderNumbers returns the number of each vertex, from 1, in the order of the sort keys.
export function callOrderNumbers<V extends { key: TVertexKey }>(
  vertices: ReadonlyArray<V>,
  sortKeyOf: (vertex: V) => TCallOrderSortKey
): Map<TVertexKey, number> {
  const keyedVertices = vertices.map(vertex => ({ key: vertex.key, sortKey: sortKeyOf(vertex) }));
  keyedVertices.sort((a, b) => compareSortKeys(a.sortKey, b.sortKey));
  return new Map(keyedVertices.map(({ key }, index) => [key, index + 1]));
}

// serviceNodeDepths returns the depth of each service node in the forest of `serviceNodes`, in which a
// service node without a parent has the depth 0. `serviceNodes` is the result of splitIntoServiceNodes,
// which lists a service node after its parent.
export function serviceNodeDepths(serviceNodes: ReadonlyArray<IServiceNode>): number[] {
  const depths: number[] = [];
  serviceNodes.forEach(({ parentIndex }) => {
    depths.push(parentIndex === undefined ? 0 : depths[parentIndex] + 1);
  });
  return depths;
}

// mergedServiceNodeSortKey returns the sort key of the earliest service node that a merged node stands for.
export function mergedServiceNodeSortKey(
  vertex: TMergedServiceNodeVertex,
  serviceNodes: ReadonlyArray<IServiceNode>,
  depthOfServiceNode: ReadonlyArray<number>,
  startTimeOf: TStartTimeOf
): TCallOrderSortKey {
  return firstSortKey(
    vertex.data.serviceNodeIndexes.map(serviceNodeIndex =>
      spanSortKey(
        timingSpanOf(serviceNodes[serviceNodeIndex]),
        depthOfServiceNode[serviceNodeIndex],
        startTimeOf
      )
    )
  );
}

// spanNodeSortKey returns the sort key of the earliest span of a node of the Span level.
export function spanNodeSortKey(
  vertex: TDagPlexusVertex<TDenseSpanMembers>,
  startTimeOf: TStartTimeOf
): TCallOrderSortKey {
  return firstSortKey(vertex.data.members.map(({ span }) => spanSortKey(span, span.depth, startTimeOf)));
}
