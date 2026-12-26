/// <reference types="vite/client" />
import type { SessionHubApi } from '../shared/types';

declare global {
  interface Window {
    sessionHub: SessionHubApi;
  }
}
