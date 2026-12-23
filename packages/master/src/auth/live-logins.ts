import type { WebSocket } from 'ws';
import type { Principal } from './routes.js';
import type { AuthService } from './service.js';
import type { TokenService } from './tokens.js';

/** Close code of a socket whose login ended (signed out, revoked, expired, its run ended). */
export const WS_UNAUTHORIZED = 4401;
/** How often an idle socket's login is checked: nothing announces an expiry or a deleted token. */
export const LOGIN_CHECK_MS = 30_000;

export interface LiveLoginsOptions {
  auth: Pick<AuthService, 'sessionActive' | 'onSessionsEnded'>;
  tokens: Pick<TokenService, 'active'>;
  checkIntervalMs?: number;
}

/**
 * Open WebSockets end with the login that opened them (VM-2011, VM-2089, VM-2229): the request's auth check runs once,
 * at the upgrade. A watched socket is checked before each frame (its route calls the check), at every session sign-out
 * and token deletion ({@link recheck}) and every {@link LOGIN_CHECK_MS}.
 */
export class LiveLogins {
  private readonly checks = new Set<() => boolean>();
  private readonly unlisten: () => void;
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(private readonly opts: LiveLoginsOptions) {
    this.unlisten = opts.auth.onSessionsEnded(() => this.recheck());
    this.timer = setInterval(() => this.recheck(), opts.checkIntervalMs ?? LOGIN_CHECK_MS);
    this.timer.unref();
  }

  /** Checks every watched socket now: a credential was just deleted. */
  recheck(): void {
    for (const check of [...this.checks]) check();
  }

  /** The original credential only: a revoked login does not fall back to trusted-network access. */
  alive(login: Principal | null): boolean {
    if (login?.via === 'trusted') return true;
    if (login?.via === 'session') return this.opts.auth.sessionActive(login.session.id);
    return login?.via === 'token' && this.opts.tokens.active(login.token.id);
  }

  /**
   * Watches a socket until it closes. The returned check says whether a frame may pass, in either direction: false once
   * the socket is closing, and it closes the socket itself when the login ended. `onEnded` runs at that moment, not
   * when the peer has answered the close.
   */
  watch(socket: WebSocket, login: Principal | null, onEnded?: () => void): () => boolean {
    const check = (): boolean => {
      if (socket.readyState !== socket.OPEN) return false;
      try {
        if (this.alive(login)) return true;
      } catch {
        socket.close(1011, 'authentication check failed');
        return false;
      }
      socket.close(WS_UNAUTHORIZED, 'authentication expired or revoked');
      onEnded?.();
      return false;
    };
    this.checks.add(check);
    socket.on('close', () => this.checks.delete(check));
    return check;
  }

  stop(): void {
    this.unlisten();
    clearInterval(this.timer);
  }
}
