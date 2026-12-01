import { describe, expect, it } from 'vitest'
import type { ComponentDefinition } from './api'
import {
  addComponentNode, addNode, alignNodes, branchFromEdge, canConnect, centerCamera, commitGraph,
  componentPortsToGraphPorts, connectPorts, deleteSelection, duplicateSelection, edgeDecorations,
  formatZoomPercent, graphHistory, graphPoint, insertEdgeWaypoint, marqueeSelection, moveEdgeSegment,
  moveEdgeWaypoint, moveLabel, moveNode, moveNodes, nextZoomStep, nodePorts, orthogonalRoute,
  reconnectEdgeEndpoint, redoGraph, removeEdgeWaypoint, resetEdgeRoute, resizeNode, routeEdge, setTag,
  undoGraph, updateEdgeStyle, zoomCamera, zoomToScale,
  type EditorGraph, type GraphEndpoint,
} from './editorGraph'

const graph: EditorGraph = {
  viewport: [10, 20, 800, 500],
  nodes: [
    { id: 'c1', kind: 'column', x: 100, y: 80, width: 40, height: 120, tag: 'K-1', label: [120, 60] },
    { id: 'p1', kind: 'pump', x: 300, y: 130, width: 60, height: 60, tag: 'P-1' },
    { id: 'l1', kind: 'level_indicator', x: 200, y: 70, width: 60, height: 60, tag: 'LT-1' },
  ],
  edges: [
    { id: 'e1', kind: 'process_flow', from: { node_id: 'c1', port_id: 'out' }, to: { node_id: 'p1', port_id: 'in' } },
  ],
}
const port = (node_id: string, port_id: string): GraphEndpoint => ({ node_id, port_id })

describe('object graph edits', () => {
  it('moves a node and its custom label and recalculates attached routes', () => {
    const moved = moveNode(graph, 'c1', [160, 90]);
    expect(moved.nodes[0]).toMatchObject({ x: 160, y: 90, label: [180, 70] });
    expect(moved.edges).toBe(graph.edges);
    expect(routeEdge(moved, moved.edges[0])).toEqual([[200, 150], [250, 150], [250, 160], [300, 160]]);
    expect(graph.nodes[0].x).toBe(100);
  });

  it('keeps the node and a translated custom label inside the sheet', () => {
    const moved = moveNode(graph, 'c1', [-900, -900]);
    expect(moved.nodes[0]).toMatchObject({ x: 10, y: 40, label: [30, 20] });
    expect(moveLabel(moved, 'c1', [900, 0]).nodes[0].label).toEqual([810, 20]);
  });

  it('selects intersecting objects independent of the direction of the marquee', () => {
    expect(marqueeSelection(graph, [255, 160], [135, 95])).toEqual(['c1', 'l1']);
    expect(marqueeSelection(graph, [135, 95], [255, 160])).toEqual(['c1', 'l1']);
  });

  it('moves a group by a shared offset when one object reaches a sheet edge', () => {
    const moved = moveNodes(graph, ['c1', 'p1'], [-400, 40]);
    expect(moved.nodes[0]).toMatchObject({ x: 10, y: 120, label: [30, 100] });
    expect(moved.nodes[1]).toMatchObject({ x: 210, y: 170 });
    expect(moved.nodes[2]).toBe(graph.nodes[2]);
  });

  it('aligns the center of selected objects along either axis', () => {
    const horizontal = alignNodes(graph, ['c1', 'l1'], 'horizontal');
    expect(horizontal.nodes[0].y + 60).toBe(horizontal.nodes[2].y + 30);
    expect(horizontal.nodes[2].x).toBe(200);
    const vertical = alignNodes(graph, ['c1', 'l1'], 'vertical');
    expect(vertical.nodes[0].x + 20).toBe(vertical.nodes[2].x + 30);
    expect(vertical.nodes[2].y).toBe(70);
  });

  it('resizes around the top-left while updating attached port geometry', () => {
    const resized = resizeNode(graph, 'c1', [70, 100]);
    expect(resized.nodes[0]).toMatchObject({ x: 100, y: 80, width: 70, height: 100, label: [120, 60] });
    expect(routeEdge(resized, resized.edges[0])[0]).toEqual([170, 130]);
  });

  it('rejects dimensions that create an ellipse, exceed the sheet or collapse an attached edge', () => {
    expect(resizeNode(graph, 'p1', [40, 80])).toBe(graph);
    expect(resizeNode(graph, 'c1', [800, 12])).toBe(graph);
    expect(resizeNode(graph, 'c1', [200, 160])).toBe(graph);
  });

  it('inserts a unique tag with standard geometry while keeping the body inside the sheet', () => {
    const inserted = addNode(graph, 'pump', [800, 520], 'p2');
    expect(inserted.nodes.at(-1)).toEqual({ id: 'p2', kind: 'pump', x: 750, y: 460, width: 60, height: 60, tag: 'P-2' });
  });

  it('accepts a complete tag and rejects invalid tag characters', () => {
    expect(setTag(graph, 'c1', ' К-102 ').nodes[0].tag).toBe('К-102');
    expect(setTag(graph, 'c1', 'К 102')).toBe(graph);
  });

  it('creates a typed attachment with canonical endpoints in either click order', () => {
    const next = connectPorts(graph, port('l1', 'signal'), port('c1', 'level-tap'), 'e2');
    expect(next.edges.at(-1)).toEqual({ id: 'e2', kind: 'instrument_attachment', from: port('c1', 'level-tap'), to: port('l1', 'signal') });
  });

  it('rejects duplicate, invalid or same-node connections', () => {
    expect(canConnect(graph, port('c1', 'out'), port('p1', 'in'))).toBe(false);
    expect(canConnect(graph, port('c1', 'missing'), port('l1', 'signal'))).toBe(false);
    expect(canConnect(graph, port('c1', 'level-tap'), port('p1', 'attachment'))).toBe(false);
    expect(canConnect(graph, port('c1', 'out'), port('c1', 'in'))).toBe(false);
  });

  it('deletes a node together with all of its connections', () => {
    const next = deleteSelection(graph, { type: 'node', id: 'c1' });
    expect(next.nodes.map(({ id }) => id)).toEqual(['p1', 'l1']);
    expect(next.edges).toEqual([]);
  });

  it('undoes and redoes completed edits and clears redo after a new edit', () => {
    const moved = moveNode(graph, 'c1', [160, 90]);
    const history = commitGraph(graphHistory(graph), moved);
    const undone = undoGraph(history);
    expect(undone.present).toBe(graph);
    expect(redoGraph(undone).present).toBe(moved);
    const branched = commitGraph(undone, setTag(graph, 'c1', 'K-2'));
    expect(branched.future).toHaveLength(0);
    expect(commitGraph(branched, branched.present)).toBe(branched);
  });

  it('edits segments, inserts/moves/removes waypoints, preserves them on node move, and resets to auto', () => {
    const shifted = moveEdgeSegment(graph, 'e1', 1, 260);
    expect(shifted.edges[0].routing).toBe('manual');
    expect(routeEdge(shifted, shifted.edges[0])).toEqual([[140, 140], [260, 140], [260, 160], [300, 160]]);

    const withWp = insertEdgeWaypoint(shifted, 'e1', [200, 140]);
    expect(withWp.edges[0].waypoints).toHaveLength(3);
    const bent = moveEdgeWaypoint(withWp, 'e1', 0, [200, 100], true);
    const bentRoute = routeEdge(bent, bent.edges[0]);
    expect(bentRoute[0]).toEqual([140, 140]);
    expect(bentRoute.at(-1)).toEqual([300, 160]);
    expect(bentRoute.some(([, y]) => y === 100)).toBe(true);

    const movedNode = moveNode(bent, 'p1', [320, 150]);
    const movedRoute = routeEdge(movedNode, movedNode.edges[0]);
    expect(movedRoute[0]).toEqual([140, 140]);
    expect(movedRoute.at(-1)).toEqual([320, 180]);
    expect(movedNode.edges[0].routing).toBe('manual');

    const trimmed = removeEdgeWaypoint(bent, 'e1', 0);
    expect(trimmed.edges[0].waypoints!.length).toBeLessThan(bent.edges[0].waypoints!.length);

    const auto = resetEdgeRoute(bent, 'e1');
    expect(auto.edges[0].routing).toBeUndefined();
    expect(auto.edges[0].waypoints).toBeUndefined();
    expect(routeEdge(auto, auto.edges[0])).toEqual([[140, 140], [220, 140], [220, 160], [300, 160]]);
  });

  it('reconnects endpoints, creates branches with junction dots, detects crossings, and updates styles', () => {
    const withPump2 = addNode(graph, 'pump', [330, 300], 'p2');
    const branched = branchFromEdge(withPump2, 'e1', [220, 150], port('p2', 'in'), 'e2');
    expect(branched.edges).toHaveLength(2);
    expect(branched.edges[1].from).toEqual(port('c1', 'out'));
    expect(branched.edges[1].to).toEqual(port('p2', 'in'));
    const dec = edgeDecorations(branched);
    expect(dec.junctions.length).toBeGreaterThanOrEqual(1);

    const reconnected = reconnectEdgeEndpoint(withPump2, 'e1', 'to', port('p2', 'in'));
    expect(reconnected.edges[0].to).toEqual(port('p2', 'in'));

    const styled = updateEdgeStyle(reconnected, 'e1', { direction: 'both', stroke_width: 3, line_style: 'dashed' });
    expect(styled.edges[0]).toMatchObject({ direction: 'both', stroke_width: 3, line_style: 'dashed' });

    const crossingGraph: EditorGraph = {
      viewport: [0, 0, 800, 500],
      nodes: [
        { id: 'v1', kind: 'vessel', x: 50, y: 200, width: 100, height: 80, tag: 'V-1' },
        { id: 'v2', kind: 'vessel', x: 400, y: 200, width: 100, height: 80, tag: 'V-2' },
        { id: 'p1', kind: 'pump', x: 240, y: 50, width: 60, height: 60, tag: 'P-1' },
        { id: 'p2', kind: 'pump', x: 240, y: 350, width: 60, height: 60, tag: 'P-2' },
      ],
      edges: [
        { id: 'h', kind: 'process_flow', from: port('v1', 'out'), to: port('v2', 'in') },
        {
          id: 'v', kind: 'process_flow', from: port('p1', 'out'), to: port('p2', 'in'),
          routing: 'manual', waypoints: [[310, 80], [270, 80], [270, 380], [230, 380]],
        },
      ],
    };
    const crossDec = edgeDecorations(crossingGraph);
    expect(crossDec.crossings).toHaveLength(1);
    expect(crossDec.crossings[0].point).toEqual([270, 240]);
    expect(crossDec.junctions).toEqual([]);
  });
});

describe('canvas geometry', () => {
  it('avoids extra segments when source and target are aligned', () => {
    expect(orthogonalRoute([140, 50], [140, 80])).toEqual([[140, 50], [140, 80]]);
    expect(orthogonalRoute([120, 50], [140, 50])).toEqual([[120, 50], [140, 50]]);
  });

  it('keeps the world point under the cursor fixed when zooming', () => {
    const camera = { x: 30, y: 50, scale: 2 };
    const cursor: [number, number] = [130, 170];
    const next = zoomCamera(camera, 1.5, cursor);
    expect(next.scale).toBe(3);
    expect(graphPoint(next, cursor)).toEqual([50, 60]);
  });

  it('centers a point under the viewport midpoint for minimap and evidence navigation', () => {
    const camera = centerCamera(2, [100, 150], [400, 200]);
    expect(camera).toEqual({ x: 0, y: -200, scale: 2 });
    expect(graphPoint(camera, [200, 100])).toEqual([100, 150]);
  });

  it('steps through predefined zoom levels, preserves cursor anchor, and formats percentages', () => {
    expect(nextZoomStep(1, 'in')).toBe(1.1);
    expect(nextZoomStep(1, 'out')).toBe(0.9);
    expect(nextZoomStep(0.37, 'in')).toBe(0.5);
    expect(nextZoomStep(0.37, 'out')).toBe(0.33);
    expect(nextZoomStep(8, 'in')).toBe(8);

    const camera = { x: 40, y: -20, scale: 0.5 };
    const anchor: [number, number] = [240, 180];
    const worldBefore = graphPoint(camera, anchor);
    const zoomed = zoomToScale(camera, 1, anchor);
    expect(zoomed.scale).toBe(1);
    expect(graphPoint(zoomed, anchor)).toEqual(worldBefore);

    expect(formatZoomPercent(1)).toBe('100%');
    expect(formatZoomPercent(0.333)).toBe('33%');
    expect(formatZoomPercent(0.005)).toBe('0,5%');
    expect(formatZoomPercent(0.00001)).toBe('0,01%');
  });
});

describe('custom components and selection duplication', () => {
  const customComponent: ComponentDefinition = {
    schema_version: '1.0',
    id: 'edu.hx.v1',
    ugo_id: 'edu.hx.v1',
    name: 'Теплообменник',
    type_label: 'Кожухотрубный теплообменник',
    category: 'Аппараты',
    description: 'Аппарат теплообмена',
    version: '1.0',
    author: 'ОмГТУ',
    origin: 'library',
    readonly: true,
    derived_from_id: null,
    base_kind: 'pump',
    element: 'custom',
    bounds: [0, 0, 80, 60],
    fill: '#e6eff6',
    svg_markup: '<g><circle cx="48" cy="40" r="24"/></g>',
    ports: [
      { id: 'feed', name: 'Вход', point: [0, 30], direction: 'in', kind: 'process' },
      { id: 'prod', name: 'Выход', point: [80, 30], direction: 'out', kind: 'process' },
      { id: 'tap', name: 'КИП', point: [40, 0], direction: 'control', kind: 'instrument' },
    ],
    rules_note: '',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  };

  it('resolves nodePorts from custom_ports proportionally to node bounds', () => {
    const specs = componentPortsToGraphPorts(customComponent);
    expect(specs).toEqual([
      { id: 'feed', rx: 0, ry: 0.5, kind: 'process' },
      { id: 'prod', rx: 1, ry: 0.5, kind: 'process' },
      { id: 'tap', rx: 0.5, ry: 0, kind: 'instrument' },
    ]);

    const customNode = {
      id: 'hx1',
      kind: 'pump' as const,
      x: 100,
      y: 200,
      width: 120,
      height: 80,
      tag: 'P-10',
      component_id: 'edu.hx.v1',
      custom_ports: specs,
      svg_markup: customComponent.svg_markup ?? undefined,
    };
    expect(nodePorts(customNode)).toEqual([
      { id: 'feed', point: [100, 240] },
      { id: 'prod', point: [220, 240] },
      { id: 'tap', point: [160, 200] },
    ]);
  });

  it('inserts a custom component via addComponentNode and allows non-square resizing', () => {
    const inserted = addComponentNode(graph, customComponent, [500, 300], 'hx-new');
    const node = inserted.nodes.at(-1)!;
    expect(node).toMatchObject({
      id: 'hx-new',
      kind: 'pump',
      x: 460,
      y: 270,
      width: 80,
      height: 60,
      tag: 'P-2',
      component_id: 'edu.hx.v1',
      svg_markup: customComponent.svg_markup,
    });
    expect(node.custom_ports).toHaveLength(3);

    const resized = resizeNode(inserted, 'hx-new', [120, 70]);
    expect(resized.nodes.at(-1)).toMatchObject({ width: 120, height: 70 });

    const connected = connectPorts(resized, port('c1', 'out'), port('hx-new', 'feed'), 'e-hx');
    expect(connected.edges.at(-1)).toEqual({
      id: 'e-hx',
      kind: 'process_flow',
      from: port('c1', 'out'),
      to: port('hx-new', 'feed'),
    });
  });

  it('duplicates selected nodes and internal edges offset inside the sheet with unique tags', () => {
    let counter = 0;
    const makeId = (prefix: 'node' | 'edge') => `${prefix}-dup-${++counter}`;
    const { graph: dupGraph, ids } = duplicateSelection(graph, ['c1', 'p1'], makeId);
    expect(ids).toHaveLength(2);
    expect(dupGraph.nodes).toHaveLength(5);
    expect(dupGraph.edges).toHaveLength(2);

    const dupC1 = dupGraph.nodes.find((n) => n.id === ids[0])!;
    const dupP1 = dupGraph.nodes.find((n) => n.id === ids[1])!;
    expect(dupC1).toMatchObject({ x: 130, y: 110, label: [150, 90], tag: 'K-2' });
    expect(dupP1).toMatchObject({ x: 330, y: 160, tag: 'P-2' });
    expect(dupGraph.edges[1]).toMatchObject({
      kind: 'process_flow',
      from: { node_id: dupC1.id, port_id: 'out' },
      to: { node_id: dupP1.id, port_id: 'in' },
    });

    const edgeToOutside = connectPorts(graph, port('c1', 'level-tap'), port('l1', 'signal'), 'e-ext');
    const partial = duplicateSelection(edgeToOutside, ['c1'], makeId);
    expect(partial.ids).toHaveLength(1);
    expect(partial.graph.edges).toHaveLength(edgeToOutside.edges.length);

    const nearCorner = addNode(graph, 'pump', [800, 520], 'edge-p');
    const clamped = duplicateSelection(nearCorner, ['edge-p'], makeId);
    const clampedNode = clamped.graph.nodes.find((n) => n.id === clamped.ids[0])!;
    expect(clampedNode.x + clampedNode.width).toBeLessThanOrEqual(810);
    expect(clampedNode.y + clampedNode.height).toBeLessThanOrEqual(520);
  });
});
