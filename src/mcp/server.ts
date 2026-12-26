#!/usr/bin/env node
/**
 * Universal MCP Server (stdio JSON-RPC 2.0)
 *
 * Mount this in ANY MCP-compatible agent (Antigravity, Codex, Claude Code,
 * Cursor, Windsurf, Cline, Zed...) so it can browse, search, and seamlessly
 * take over sessions from ANY other local agent via the Canonical IR layer.
 */
import readline from 'readline';
import { SessionHubRegistry } from '../core/registry';
import type { AgentId } from '../shared/ir';

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const TOOLS = [
  {
    name: 'list_sessions',
    description:
      'List recent local AI coding agent sessions across Codex, Antigravity, WorkBuddy, Claude Code, Gemini CLI, and Cursor via the unified Canonical IR layer.',
    inputSchema: {
      type: 'object',
      properties: {
        agent: {
          type: 'string',
          description: 'Optional filter: all, codex, antigravity, workbuddy, claude-code, gemini-cli, cursor',
        },
        limit: {
          type: 'number',
          description: 'Maximum sessions to return (default 20, max 100)',
        },
      },
    },
  },
  {
    name: 'search_sessions',
    description: 'Search local sessions across all coding agents by keyword, workspace, model, or session ID.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search keyword' },
        agent: { type: 'string', description: 'Optional agent filter' },
        limit: { type: 'number', description: 'Max results (default 20)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'get_session_handoff',
    description:
      'Generate a structured cross-agent Handoff Packet (summary + files touched + recent verbatim turns + full archive path) for any session UID (e.g. codex:<id> or antigravity:<id>) so the current agent can continue working seamlessly.',
    inputSchema: {
      type: 'object',
      properties: {
        uid: { type: 'string', description: 'Session UID from list_sessions/search_sessions (e.g. codex:xxxx)' },
        transferMode: { type: 'string', enum: ['smart', 'active-context', 'full-history', 'recent-turns'], default: 'smart' },
        recentTurns: { type: 'number', description: 'Message count for recent-turns mode (default 8)' },
      },
      required: ['uid'],
    },
  },
  {
    name: 'read_session_messages',
    description: 'Read normalized Canonical IR messages from a specific session UID with pagination.',
    inputSchema: {
      type: 'object',
      properties: {
        uid: { type: 'string', description: 'Session UID (e.g. codex:xxxx)' },
        offset: { type: 'number', description: 'Start message index (default 0)' },
        limit: { type: 'number', description: 'Number of messages to read (default 20, max 100)' },
      },
      required: ['uid'],
    },
  },
];

export function handleMcpRequest(registry: SessionHubRegistry, req: JsonRpcRequest): Record<string, unknown> | null {
  if (req.method === 'notifications/initialized') {
    return null;
  }

  if (req.method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id: req.id ?? null,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'agent-session-hub', version: '0.1.0' },
      },
    };
  }

  if (req.method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id: req.id ?? null,
      result: { tools: TOOLS },
    };
  }

  if (req.method === 'tools/call') {
    const params = req.params || {};
    const name = String(params.name || '');
    const args = (params.arguments && typeof params.arguments === 'object'
      ? params.arguments
      : {}) as Record<string, unknown>;

    try {
      const text = executeTool(registry, name, args);
      return {
        jsonrpc: '2.0',
        id: req.id ?? null,
        result: {
          content: [{ type: 'text', text }],
        },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id: req.id ?? null,
        result: {
          isError: true,
          content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
        },
      };
    }
  }

  return {
    jsonrpc: '2.0',
    id: req.id ?? null,
    error: { code: -32601, message: `Method not found: ${req.method}` },
  };
}

function executeTool(registry: SessionHubRegistry, name: string, args: Record<string, unknown>): string {
  if (name === 'list_sessions') {
    registry.refreshIndex();
    const agent = (args.agent as AgentId | 'all' | undefined) || 'all';
    const limit = Math.max(1, Math.min(100, Number(args.limit) || 20));
    const list = registry.searchSessions('', agent).slice(0, limit);
    return JSON.stringify(list, null, 2);
  }

  if (name === 'search_sessions') {
    registry.refreshIndex();
    const query = String(args.query || '');
    const agent = (args.agent as AgentId | 'all' | undefined) || 'all';
    const limit = Math.max(1, Math.min(100, Number(args.limit) || 20));
    const list = registry.searchSessions(query, agent).slice(0, limit);
    return JSON.stringify(list, null, 2);
  }

  if (name === 'get_session_handoff') {
    const uid = String(args.uid || '');
    const session = registry.getSession(uid);
    if (!session) throw new Error(`Session not found: ${uid}`);
    const mode = args.transferMode ?? (typeof args.recentTurns === 'number' ? 'recent-turns' : 'smart');
    if (mode !== 'smart' && mode !== 'active-context' && mode !== 'full-history' && mode !== 'recent-turns') {
      throw new Error('Invalid transferMode');
    }
    const saved = registry.store.saveHandoffArtifacts(session, {
      transferMode: mode,
      recentTurns: typeof args.recentTurns === 'number' ? args.recentTurns : 8,
    });
    return saved.handoffPrompt;
  }

  if (name === 'read_session_messages') {
    const uid = String(args.uid || '');
    const session = registry.getSession(uid);
    if (!session) throw new Error(`Session not found: ${uid}`);
    const offset = Math.max(0, Number(args.offset) || 0);
    const limit = Math.max(1, Math.min(100, Number(args.limit) || 20));
    return JSON.stringify(
      {
        uid: session.uid,
        title: session.title,
        totalMessages: session.messages.length,
        offset,
        messages: session.messages.slice(offset, offset + limit),
      },
      null,
      2
    );
  }

  throw new Error(`Unknown tool: ${name}`);
}

if (require.main === module) {
  const registry = new SessionHubRegistry();
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const req = JSON.parse(trimmed) as JsonRpcRequest;
      const resp = handleMcpRequest(registry, req);
      if (resp) {
        process.stdout.write(JSON.stringify(resp) + '\n');
      }
    } catch (err) {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: err instanceof Error ? err.message : 'Parse error' },
        }) + '\n'
      );
    }
  });
}
