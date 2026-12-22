import type { AgentId, CanonicalSession, CanonicalSessionSummary } from '../../shared/ir';
import type { ContinueMode, HandoffOptions, HandoffResult } from '../../shared/types';
import type { PlatformPaths } from '../paths';
import type { SavedHandoffFiles } from '../store';

export interface AgentDescriptor {
  id: AgentId;
  name: string;
  tagline: string;
  accentColor: string;
  continueMode: ContinueMode;
  continueLabel: string;
  continueDescription: string;
}

/**
 * Every coding agent integrates with the Hub by implementing this single interface:
 * - Reader: `listSessions()` & `readSession()` -> converts native format to Canonical IR
 * - Writer: `continueSession()` -> converts Canonical IR to target native session or handoff
 */
export interface AgentAdapter {
  readonly descriptor: AgentDescriptor;
  getStoragePath(paths: PlatformPaths): string;
  isInstalled(paths: PlatformPaths): boolean;
  listSessions(paths: PlatformPaths): CanonicalSessionSummary[];
  readSession(paths: PlatformPaths, nativeId: string, sourceFilePath?: string): CanonicalSession | null;
  continueSession(
    paths: PlatformPaths,
    session: CanonicalSession,
    artifacts: SavedHandoffFiles,
    options: HandoffOptions
  ): HandoffResult;
}
