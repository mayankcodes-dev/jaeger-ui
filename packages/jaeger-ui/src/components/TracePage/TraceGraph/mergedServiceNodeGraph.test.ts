// Copyright (c) 2026 The Jaeger Authors.
// SPDX-License-Identifier: Apache-2.0

import { loadLevelsTestTrace } from './levelsTestTrace';
import { buildMergedServiceNodeGraph, type TMergedServiceNodeGraph } from './mergedServiceNodeGraph';
import { traceOfSpans } from '../../../model/test/traceOfSpans';
import { derivationByName } from '../../../model/service-hops/derivations';
import { mergeServiceNodes, type IMergeOptions } from '../../../model/service-hops/merged-nodes';
import { splitIntoServiceNodes } from '../../../model/service-hops/service-nodes';
import type { IOtelTrace } from '../../../types/otel';

function graphOf(
  trace: IOtelTrace,
  derivationName: string,
  mergeOptions?: IMergeOptions
): TMergedServiceNodeGraph {
  const serviceNodes = splitIntoServiceNodes(trace);
  const derivation = derivationByName(derivationName);
  return buildMergedServiceNodeGraph(
    trace,
    serviceNodes,
    mergeServiceNodes(serviceNodes, derivation, mergeOptions),
    derivation
  );
}

function nodeSummariesOf(graph: TMergedServiceNodeGraph) {
  return graph.vertices.map(({ key, data: { service, instance, endpoint, count } }) => ({
    key,
    service,
    instance,
    endpoint,
    count,
  }));
}

describe('buildMergedServiceNodeGraph', () => {
  const trace = loadLevelsTestTrace();

  describe('at the Service level', () => {
    const graph = graphOf(trace, 'graph-by-service');

    it('has one vertex for all the calls to a service from one caller', () => {
      expect(nodeSummariesOf(graph)).toEqual([
        { key: '0', service: 'frontend', instance: undefined, endpoint: undefined, count: 1 },
        { key: '1', service: 'cart', instance: undefined, endpoint: undefined, count: 3 },
        { key: '2', service: 'postgresql', instance: undefined, endpoint: undefined, count: 1 },
        { key: '3', service: 'orders', instance: undefined, endpoint: undefined, count: 1 },
        { key: '4', service: 'worker', instance: undefined, endpoint: undefined, count: 2 },
        { key: '5', service: 'mailer', instance: undefined, endpoint: undefined, count: 1 },
      ]);
    });

    it('has the time and the self time of a node in microseconds, and their shares in percent', () => {
      const [frontend, cart] = graph.vertices.map(vertex => vertex.data);

      // frontend waits for cart for 40ms, for the database for 8ms, for the queue for 2ms and for the
      // synchronous call to worker for 2ms.
      expect(frontend).toMatchObject({
        duration: 100000,
        selfTime: 48000,
        percentOfTrace: 100,
        percentSelfTime: 48,
      });
      expect(cart).toMatchObject({
        duration: 40000,
        selfTime: 40000,
        percentOfTrace: 40,
        percentSelfTime: 100,
      });
    });

    it('marks the nodes whose service nodes are all synthetic', () => {
      expect(
        graph.vertices.filter(vertex => vertex.data.isSynthetic).map(vertex => vertex.data.service)
      ).toEqual(['postgresql', 'orders']);
    });

    it('has an edge from the parent of each node, non-blocking when every hop on it is a message', () => {
      expect(graph.edges).toEqual([
        { from: '0', to: '1', isNonBlocking: false, hasError: false },
        { from: '0', to: '2', isNonBlocking: false, hasError: false },
        // The callee reported no spans, and the caller span is a PRODUCER span.
        { from: '0', to: '3', isNonBlocking: true, hasError: false },
        // One hop to worker is a message and the other is a synchronous call.
        { from: '0', to: '4', isNonBlocking: false, hasError: false },
        { from: '0', to: '5', isNonBlocking: true, hasError: false },
      ]);
    });

    it('has an edge from a parent that is not the root', () => {
      const attributes = { 'db.system': 'postgresql' };
      const nestedTrace = traceOfSpans([
        { id: 'f1', service: 'frontend', start: 0, end: 100 },
        { id: 'c1', parent: 'f1', service: 'cart', start: 10, end: 90 },
        { id: 'q1', parent: 'c1', service: 'cart', kind: 'client', start: 20, end: 30, attributes },
      ]);

      const graph = graphOf(nestedTrace, 'graph-by-service');

      expect(nodeSummariesOf(graph).map(({ service }) => service)).toEqual([
        'frontend',
        'cart',
        'postgresql',
      ]);
      // The database is called by cart, not by the root, so its edge starts at the node of cart.
      expect(graph.edges).toEqual([
        { from: '0', to: '1', isNonBlocking: false, hasError: false },
        { from: '1', to: '2', isNonBlocking: false, hasError: false },
      ]);
    });

    it('carries the number of service nodes that have an error', () => {
      const failedTrace = traceOfSpans([
        { id: 'f1', service: 'frontend', start: 0, end: 100, hasError: true },
        { id: 'c1', parent: 'f1', service: 'cart', start: 10, end: 30, hasError: true },
        { id: 'c2', parent: 'f1', service: 'cart', start: 40, end: 50 },
      ]);

      const graph = graphOf(failedTrace, 'graph-by-service');

      expect(
        graph.vertices.map(({ data: { service, count, errors } }) => ({ service, count, errors }))
      ).toEqual([
        { service: 'frontend', count: 1, errors: 1 },
        { service: 'cart', count: 2, errors: 1 },
      ]);
    });

    it('lists the spans of the service nodes that a node stands for, and the caller span of a synthetic service node', () => {
      const spanNamesOf = (service: string) =>
        graph.vertices.find(vertex => vertex.data.service === service)!.data.spans.map(span => span.name);

      expect(spanNamesOf('cart')).toEqual(['GET /cart', 'GET /cart', 'POST /cart']);
      expect(spanNamesOf('worker')).toEqual(['process', 'handle']);
      expect(spanNamesOf('postgresql')).toEqual(['SELECT']);
    });
  });

  it('at the Endpoint level has one vertex for all the calls to an endpoint from one caller', () => {
    const graph = graphOf(trace, 'graph-by-endpoint');

    expect(nodeSummariesOf(graph)).toEqual([
      { key: '0', service: 'frontend', instance: undefined, endpoint: 'GET /', count: 1 },
      { key: '1', service: 'cart', instance: undefined, endpoint: 'GET /cart', count: 2 },
      { key: '2', service: 'cart', instance: undefined, endpoint: 'POST /cart', count: 1 },
      { key: '3', service: 'postgresql', instance: undefined, endpoint: 'SELECT', count: 1 },
      { key: '4', service: 'orders', instance: undefined, endpoint: 'publish', count: 1 },
      { key: '5', service: 'worker', instance: undefined, endpoint: 'process', count: 1 },
      { key: '6', service: 'worker', instance: undefined, endpoint: 'handle', count: 1 },
      { key: '7', service: 'mailer', instance: undefined, endpoint: 'mail', count: 1 },
    ]);
    // Each endpoint of worker has an edge of its own: the message, and then the synchronous call.
    expect(graph.edges.filter(edge => edge.to === '5' || edge.to === '6')).toEqual([
      { from: '0', to: '5', isNonBlocking: true, hasError: false },
      { from: '0', to: '6', isNonBlocking: false, hasError: false },
    ]);
  });

  it('with the split by instance has a vertex for each instance, and no instance where none is reported', () => {
    const graph = graphOf(trace, 'graph-by-service-and-instance');

    expect(nodeSummariesOf(graph).slice(0, 4)).toEqual([
      { key: '0', service: 'frontend', instance: undefined, endpoint: undefined, count: 1 },
      { key: '1', service: 'cart', instance: 'i-1', endpoint: undefined, count: 1 },
      { key: '2', service: 'cart', instance: 'i-2', endpoint: undefined, count: 1 },
      { key: '3', service: 'cart', instance: undefined, endpoint: undefined, count: 1 },
    ]);
  });

  it('with the split by instance at the Endpoint level has the instance and the endpoint', () => {
    const graph = graphOf(trace, 'graph-by-endpoint-and-instance');

    expect(nodeSummariesOf(graph)[1]).toEqual({
      key: '1',
      service: 'cart',
      instance: 'i-1',
      endpoint: 'GET /cart',
      count: 1,
    });
  });

  it('shows the names that the trace loader gives to a span without a service and without a name', () => {
    const unnamedTrace = traceOfSpans([{ id: 'a1', name: '', start: 0, end: 10 }]);

    const graph = graphOf(unnamedTrace, 'graph-by-endpoint');

    expect(nodeSummariesOf(graph)).toEqual([
      { key: '0', service: 'unknown-service', instance: undefined, endpoint: 'no-name', count: 1 },
    ]);
  });

  describe('failed calls', () => {
    // The number of failed calls to each node, and whether the edge into the node has a failed hop.
    function failuresOf(graph: TMergedServiceNodeGraph) {
      return graph.vertices.map(({ key, data: { service, count, errors } }) => ({
        service,
        count,
        errors,
        hasErrorOnEdge: graph.edges.find(edge => edge.to === key)?.hasError,
      }));
    }

    it('counts the failed calls to a node, and marks the edge on which one of two hops failed', () => {
      const trace = traceOfSpans([
        { id: 'f1', service: 'frontend', name: 'GET /', start: 0, end: 100 },
        { id: 'c1', parent: 'f1', service: 'cart', name: 'GET /cart', start: 10, end: 20 },
        {
          id: 'c2',
          parent: 'f1',
          service: 'cart',
          name: 'GET /cart',
          start: 30,
          end: 40,
          hasError: true,
        },
        { id: 'b1', parent: 'f1', service: 'billing', name: 'charge', start: 50, end: 60 },
      ]);

      expect(failuresOf(graphOf(trace, 'graph-by-service'))).toEqual([
        { service: 'frontend', count: 1, errors: 0, hasErrorOnEdge: undefined },
        { service: 'cart', count: 2, errors: 1, hasErrorOnEdge: true },
        { service: 'billing', count: 1, errors: 0, hasErrorOnEdge: false },
      ]);
    });

    it('counts a call whose CLIENT or PRODUCER caller span failed, whatever the callee reports', () => {
      const trace = traceOfSpans([
        { id: 'f1', service: 'frontend', name: 'GET /', start: 0, end: 100 },
        // The callee reports no spans.
        {
          id: 'f2',
          parent: 'f1',
          service: 'frontend',
          name: 'SELECT',
          kind: 'client',
          start: 10,
          end: 20,
          attributes: { 'db.system': 'postgresql' },
          hasError: true,
        },
        // The callee completed the call without an error.
        {
          id: 'f3',
          parent: 'f1',
          service: 'frontend',
          name: 'reserve',
          kind: 'client',
          start: 30,
          end: 40,
          hasError: true,
        },
        { id: 'e1', parent: 'f3', service: 'inventory', name: 'reserve', start: 31, end: 39 },
        {
          id: 'f4',
          parent: 'f1',
          service: 'frontend',
          name: 'publish',
          kind: 'producer',
          start: 50,
          end: 55,
          hasError: true,
        },
        { id: 'd1', parent: 'f4', service: 'mailer', name: 'mail', kind: 'consumer', start: 60, end: 70 },
        // A caller span that is not a CLIENT or PRODUCER span does not make the call a failed one.
        {
          id: 'f5',
          parent: 'f1',
          service: 'frontend',
          name: 'audit',
          kind: 'internal',
          start: 80,
          end: 90,
          hasError: true,
        },
        { id: 'a1', parent: 'f5', service: 'audit-log', name: 'append', start: 81, end: 89 },
      ]);

      const graph = graphOf(trace, 'graph-by-service');

      expect(failuresOf(graph)).toEqual([
        { service: 'frontend', count: 1, errors: 0, hasErrorOnEdge: undefined },
        { service: 'postgresql', count: 1, errors: 1, hasErrorOnEdge: true },
        { service: 'inventory', count: 1, errors: 1, hasErrorOnEdge: true },
        { service: 'mailer', count: 1, errors: 1, hasErrorOnEdge: true },
        { service: 'audit-log', count: 1, errors: 0, hasErrorOnEdge: false },
      ]);
      expect(graph.vertices[1].data.isSynthetic).toBe(true);
      // The failed message keeps its dash.
      expect(graph.edges.find(edge => edge.to === '3')).toMatchObject({
        isNonBlocking: true,
        hasError: true,
      });
    });
  });

  describe('the edges into a combined node', () => {
    // A calls B, and C sends a message to B. The first letter of an ID names the service of the span.
    const spans = [
      { id: 'a1', service: 'A', start: 0, end: 100 },
      { id: 'b1', parent: 'a1', service: 'B', start: 10, end: 20, hasError: true },
      { id: 'c1', parent: 'a1', service: 'C', start: 30, end: 60 },
      { id: 'b2', parent: 'c1', service: 'B', kind: 'consumer' as const, start: 40, end: 50 },
    ];
    const edgesIntoB = (graph: TMergedServiceNodeGraph) => {
      const serviceOfKey = new Map(graph.vertices.map(({ key, data }) => [key, data.service]));
      return graph.edges
        .filter(edge => serviceOfKey.get(edge.to) === 'B')
        .map(({ from, isNonBlocking, hasError }) => ({
          caller: serviceOfKey.get(from),
          isNonBlocking,
          hasError,
        }));
    };

    it('are each non-blocking or failed by their own hops', () => {
      const graph = graphOf(traceOfSpans(spans), 'graph-by-service', { combineRepeatedNodes: true });

      expect(edgesIntoB(graph)).toEqual([
        { caller: 'A', isNonBlocking: false, hasError: true },
        { caller: 'C', isNonBlocking: true, hasError: false },
      ]);
    });

    it('are blocking when one of their hops is a synchronous call and the other is a message', () => {
      const trace = traceOfSpans([...spans, { id: 'b3', parent: 'c1', service: 'B', start: 51, end: 55 }]);
      const graph = graphOf(trace, 'graph-by-service', { combineRepeatedNodes: true });

      expect(edgesIntoB(graph)).toEqual([
        { caller: 'A', isNonBlocking: false, hasError: true },
        { caller: 'C', isNonBlocking: false, hasError: false },
      ]);
    });
  });

  it('gives a zero share to a node of a trace without a duration', () => {
    const instantTrace = traceOfSpans([{ id: 'a1', service: 'frontend', start: 0, end: 0 }]);

    const [vertex] = graphOf(instantTrace, 'graph-by-service').vertices;

    expect(vertex.data).toMatchObject({ duration: 0, percentOfTrace: 0, percentSelfTime: 0 });
  });
});
