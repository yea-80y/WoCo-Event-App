/**
 * The account on an organiser's website and on a single event's page: nobody is signed in.
 *
 * Those pages offer no sign-in, so their builds put this in place of the login store
 * (vite-plugins/signed-out.ts) and a visitor never downloads the login and signing code. Signing in
 * with WoCo there will open WoCo's own window, loaded when somebody asks for it: this is what it
 * will take the place of, and the login store stays out of other people's websites.
 */
import type { auth as store } from "./auth-store.svelte.js";

export const auth = {
  isAuthenticated: false,
  isConnected: false,
  hasSession: false,
  parent: null,
  sessionAddress: null,
  ensureSession: async () => false,
  getAccountSecrets: async () => null,
  /** Nothing goes to our server in anybody's name: a signed request stops here (api/client.ts). */
  signRequest: async () => null,
  // What follows a signed request the server refused: never reached.
  resetSession: async () => {},
  onDeviceRemoved: async () => {},
  onSessionRevoked: async () => {},
  onSessionRejected: () => {},
} satisfies Partial<typeof store>;
