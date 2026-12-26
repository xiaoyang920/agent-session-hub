import type { AgentId, CanonicalSessionSummary } from './ir';
import type { AppLinkStatus } from './types';

export interface SidebarThreadNode {
  session: CanonicalSessionSummary;
  children: CanonicalSessionSummary[];
  /** Latest updatedAt among the session itself and any nested child sessions */
  sortUpdatedAt: string;
}

export interface SidebarGroups {
  projects: Array<[string, SidebarThreadNode[]]>;
  ungrouped: SidebarThreadNode[];
  /** Total top-level items across projects + ungrouped */
  totalCount: number;
}

export function normalizeProjectGroup(workspacePath?: string): string | null {
  if (!workspacePath) return null;
  if (/[/\\]Documents[/\\]Codex[/\\]\d{4}-\d{2}-\d{2}[/\\]/i.test(workspacePath)) {
    return null;
  }
  const parts = workspacePath.split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] || workspacePath;
}

function collectMemberUids(
  unified: CanonicalSessionSummary,
  appLinks: AppLinkStatus[]
): string[] {
  const uids = new Set<string>(unified.shared?.followed);
  const shared = unified.shared;
  if (!shared) return [];

  for (const link of appLinks) {
    if (link.thread === unified.uid) {
      uids.add(`codex:${link.codex.id}`);
      uids.add(`antigravity:${link.antigravity.id}`);
      if (link.workbuddy) uids.add(`workbuddy:${link.workbuddy.id}`);
    }
  }

  if (shared.sourceUid && shared.sourceUid !== unified.uid) {
    uids.add(shared.sourceUid);
  }

  for (const [agent, binding] of Object.entries(shared.bindings)) {
    if (binding?.nativeId) {
      uids.add(`${agent}:${binding.nativeId}`);
    }
  }

  return [...uids];
}

/**
 * Builds top-level sidebar nodes where native sessions belonging to a unified
 * session (via appLinks, sourceUid, or bindings) are nested as children under
 * that unified session instead of appearing as duplicate top-level siblings.
 */
export function buildSidebarNodes(
  sessions: CanonicalSessionSummary[],
  appLinks: AppLinkStatus[]
): SidebarThreadNode[] {
  const byUid = new Map<string, CanonicalSessionSummary>();
  for (const s of sessions) {
    byUid.set(s.uid, s);
  }

  // Process unified sessions in recency order so if a native session is referenced
  // by multiple unified threads, the most recently updated unified thread claims it.
  const unifiedSessions = sessions
    .filter((s) => Boolean(s.shared))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  const claimedNativeUids = new Set<string>();
  const childrenByUnifiedUid = new Map<string, CanonicalSessionSummary[]>();

  for (const unified of unifiedSessions) {
    const memberUids = collectMemberUids(unified, appLinks);
    const children: CanonicalSessionSummary[] = [];

    for (const memberUid of memberUids) {
      if (claimedNativeUids.has(memberUid)) continue;
      const nativeSession = byUid.get(memberUid);
      if (!nativeSession || nativeSession.shared) continue;
      claimedNativeUids.add(memberUid);
      children.push(nativeSession);
    }

    children.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    childrenByUnifiedUid.set(unified.uid, children);
  }

  const nodes: SidebarThreadNode[] = [];
  for (const s of sessions) {
    if (!s.shared && claimedNativeUids.has(s.uid)) {
      continue;
    }
    const children = s.shared ? (childrenByUnifiedUid.get(s.uid) ?? []) : [];
    let sortUpdatedAt = s.updatedAt;
    for (const child of children) {
      if (child.updatedAt.localeCompare(sortUpdatedAt) > 0) {
        sortUpdatedAt = child.updatedAt;
      }
    }
    nodes.push({ session: s, children, sortUpdatedAt });
  }

  nodes.sort((a, b) => b.sortUpdatedAt.localeCompare(a.sortUpdatedAt));
  return nodes;
}

export function nodeMatchesAgent(node: SidebarThreadNode, agent: AgentId): boolean {
  const { session, children } = node;
  if (!session.shared) {
    return session.agent === agent;
  }
  if (children.some((c) => c.agent === agent)) {
    return true;
  }
  if (agent in session.shared.bindings) {
    return true;
  }
  // Empty / unbound unified session falls back to its initial agent
  return children.length === 0 && Object.keys(session.shared.bindings).length === 0 && session.agent === agent;
}

function sessionMatchesQuery(s: CanonicalSessionSummary, q: string): boolean {
  return (
    s.title.toLowerCase().includes(q) ||
    s.preview.toLowerCase().includes(q) ||
    s.nativeId.toLowerCase().includes(q) ||
    (s.workspacePath?.toLowerCase().includes(q) ?? false) ||
    (s.model?.toLowerCase().includes(q) ?? false)
  );
}

export function filterAndGroupSidebarNodes(
  nodes: SidebarThreadNode[],
  selectedAgent: AgentId | 'all',
  searchQuery: string
): SidebarGroups {
  const q = searchQuery.trim().toLowerCase();
  const filtered: SidebarThreadNode[] = [];

  for (const node of nodes) {
    if (selectedAgent !== 'all' && !nodeMatchesAgent(node, selectedAgent)) {
      continue;
    }

    const agentChildren =
      selectedAgent === 'all'
        ? node.children
        : node.children.filter((c) => c.agent === selectedAgent);

    if (!q) {
      filtered.push({ ...node, children: agentChildren });
      continue;
    }

    const parentMatches = sessionMatchesQuery(node.session, q);
    if (parentMatches) {
      filtered.push({ ...node, children: agentChildren });
      continue;
    }

    const matchingChildren = agentChildren.filter((c) => sessionMatchesQuery(c, q));
    if (matchingChildren.length > 0) {
      filtered.push({ ...node, children: matchingChildren });
    }
  }

  const projectMap = new Map<string, SidebarThreadNode[]>();
  const ungrouped: SidebarThreadNode[] = [];

  for (const node of filtered) {
    const ws = normalizeProjectGroup(node.session.workspacePath);
    if (ws) {
      const list = projectMap.get(ws) || [];
      list.push(node);
      projectMap.set(ws, list);
    } else {
      ungrouped.push(node);
    }
  }

  const projects = [...projectMap.entries()].sort((a, b) =>
    b[1][0].sortUpdatedAt.localeCompare(a[1][0].sortUpdatedAt)
  );

  return { projects, ungrouped, totalCount: filtered.length };
}
