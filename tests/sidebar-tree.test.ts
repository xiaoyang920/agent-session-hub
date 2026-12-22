import test from 'node:test';
import assert from 'node:assert/strict';
import type { AgentId, CanonicalSessionSummary } from '../src/shared/ir';
import type { AppLinkStatus } from '../src/shared/types';
import {
  buildSidebarNodes,
  filterAndGroupSidebarNodes,
  nodeMatchesAgent,
} from '../src/shared/sidebar-tree';

function makeSession(
  overrides: Partial<CanonicalSessionSummary> & { uid: string; agent: AgentId; nativeId: string; title: string }
): CanonicalSessionSummary {
  return {
    workspacePath: '/Users/dev/agent-session-hub',
    createdAt: '2026-12-22T01:00:00.000Z',
    updatedAt: '2026-12-22T01:00:00.000Z',
    messageCount: 4,
    userMessageCount: 2,
    preview: overrides.title,
    sourceFilePath: `/tmp/${overrides.nativeId}.jsonl`,
    fileSizeBytes: 1024,
    ...overrides,
  };
}

test('buildSidebarNodes nests app-linked and bound native sessions under their unified session', () => {
  const unified = makeSession({
    uid: 'shared:u-1',
    agent: 'codex',
    nativeId: 'u-1',
    title: 'Explain Codex token count breakdown',
    updatedAt: '2026-12-22T01:10:00.000Z',
    shared: {
      selected: 'antigravity',
      bindings: {},
      baseCount: 10,
      count: 4,
    },
  });
  const codexChild = makeSession({
    uid: 'codex:cx-1',
    agent: 'codex',
    nativeId: 'cx-1',
    title: 'Explain Codex token count breakdown',
    updatedAt: '2026-12-22T01:20:00.000Z',
  });
  const agChild = makeSession({
    uid: 'antigravity:ag-1',
    agent: 'antigravity',
    nativeId: 'ag-1',
    title: 'Number 1',
    updatedAt: '2026-12-22T01:30:00.000Z',
  });
  const standalone = makeSession({
    uid: 'codex:cx-2',
    agent: 'codex',
    nativeId: 'cx-2',
    title: 'Unrelated task',
    updatedAt: '2026-12-22T01:15:00.000Z',
  });

  const links: AppLinkStatus[] = [
    {
      id: 'link-1',
      thread: 'shared:u-1',
      workspace: '/Users/dev/agent-session-hub',
      codex: { id: 'cx-1', title: codexChild.title },
      antigravity: { id: 'ag-1', title: agChild.title },
      status: { codex: {}, antigravity: {} },
    },
  ];

  const nodes = buildSidebarNodes([unified, codexChild, agChild, standalone], links);
  assert.equal(nodes.length, 2);
  assert.equal(nodes[0].session.uid, 'shared:u-1');
  assert.equal(nodes[0].sortUpdatedAt, '2026-12-22T01:30:00.000Z');
  assert.deepEqual(
    nodes[0].children.map((c) => c.uid),
    ['antigravity:ag-1', 'codex:cx-1']
  );
  assert.equal(nodes[1].session.uid, 'codex:cx-2');
  assert.deepEqual(nodes[1].children, []);
});

test('buildSidebarNodes also wraps sessions via sourceUid and bindings without duplicating', () => {
  const unified = makeSession({
    uid: 'shared:u-2',
    agent: 'codex',
    nativeId: 'u-2',
    title: 'Refactor auth',
    updatedAt: '2026-12-22T02:00:00.000Z',
    shared: {
      sourceUid: 'codex:cx-src',
      selected: 'antigravity',
      bindings: {
        codex: { nativeId: 'cx-src', through: 5 },
        antigravity: { nativeId: 'ag-bound', through: 5 },
      },
      baseCount: 3,
      count: 2,
    },
  });
  const cxSrc = makeSession({
    uid: 'codex:cx-src',
    agent: 'codex',
    nativeId: 'cx-src',
    title: 'Refactor auth',
    updatedAt: '2026-12-22T01:50:00.000Z',
  });
  const agBound = makeSession({
    uid: 'antigravity:ag-bound',
    agent: 'antigravity',
    nativeId: 'ag-bound',
    title: 'AG auth helper',
    updatedAt: '2026-12-22T01:55:00.000Z',
  });

  const nodes = buildSidebarNodes([unified, cxSrc, agBound], []);
  assert.equal(nodes.length, 1);
  assert.deepEqual(
    nodes[0].children.map((c) => c.uid),
    ['antigravity:ag-bound', 'codex:cx-src']
  );
});

test('filterAndGroupSidebarNodes supports agent filter and child-title search', () => {
  const unified = makeSession({
    uid: 'shared:u-1',
    agent: 'codex',
    nativeId: 'u-1',
    title: 'Explain Codex token count breakdown',
    updatedAt: '2026-12-22T01:10:00.000Z',
    shared: { selected: 'antigravity', bindings: {}, baseCount: 1, count: 1 },
  });
  const codexChild = makeSession({
    uid: 'codex:cx-1',
    agent: 'codex',
    nativeId: 'cx-1',
    title: 'Explain Codex token count breakdown',
    updatedAt: '2026-12-22T01:20:00.000Z',
  });
  const agChild = makeSession({
    uid: 'antigravity:ag-1',
    agent: 'antigravity',
    nativeId: 'ag-1',
    title: 'Number 1',
    updatedAt: '2026-12-22T01:30:00.000Z',
  });
  const links: AppLinkStatus[] = [
    {
      id: 'link-1',
      thread: 'shared:u-1',
      workspace: '/Users/dev/agent-session-hub',
      codex: { id: 'cx-1', title: codexChild.title },
      antigravity: { id: 'ag-1', title: agChild.title },
      status: { codex: {}, antigravity: {} },
    },
  ];

  const nodes = buildSidebarNodes([unified, codexChild, agChild], links);
  assert.equal(nodeMatchesAgent(nodes[0], 'antigravity'), true);
  assert.equal(nodeMatchesAgent(nodes[0], 'codex'), true);
  assert.equal(nodeMatchesAgent(nodes[0], 'cursor'), false);

  const agOnly = filterAndGroupSidebarNodes(nodes, 'antigravity', '');
  assert.equal(agOnly.projects.length, 1);
  assert.equal(agOnly.projects[0][1].length, 1);
  assert.deepEqual(
    agOnly.projects[0][1][0].children.map((c) => c.uid),
    ['antigravity:ag-1']
  );

  const childSearch = filterAndGroupSidebarNodes(nodes, 'all', 'Number 1');
  assert.equal(childSearch.projects.length, 1);
  assert.equal(childSearch.projects[0][1][0].session.uid, 'shared:u-1');
  assert.deepEqual(
    childSearch.projects[0][1][0].children.map((c) => c.uid),
    ['antigravity:ag-1']
  );

  const parentSearch = filterAndGroupSidebarNodes(nodes, 'all', 'Explain Codex');
  assert.deepEqual(
    parentSearch.projects[0][1][0].children.map((c) => c.uid),
    ['antigravity:ag-1', 'codex:cx-1']
  );
});
