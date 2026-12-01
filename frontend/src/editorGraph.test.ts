import { describe, expect, it } from 'vitest'
import {
  addNode, alignNodes, canConnect, centerCamera, commitGraph, connectPorts, deleteSelection, graphHistory,
  graphPoint, marqueeSelection, moveLabel, moveNode, moveNodes, orthogonalRoute, redoGraph, resizeNode, routeEdge, setTag, undoGraph, zoomCamera,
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
});
