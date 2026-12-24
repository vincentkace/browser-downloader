import { DurableObject } from "cloudflare:workers";
import { handleRequest, type AuthStore, type WorkerEnv } from "./core";

interface Env extends WorkerEnv {
  AUTH_STATE: DurableObjectNamespace<AuthState>;
}

interface LoginRecord {
  attempts: number;
  resetAt: number;
}

export class AuthState extends DurableObject<Env> implements AuthStore {
  async createSession(sid: string, exp: number): Promise<void> {
    await this.ctx.storage.put(`session:${sid}`, exp);
    await this.scheduleCleanup(exp * 1000);
  }

  async hasSession(sid: string, exp: number): Promise<boolean> {
    const stored = await this.ctx.storage.get<number>(`session:${sid}`);
    if (stored !== exp) return false;
    if (exp <= Math.floor(Date.now() / 1000)) {
      await this.ctx.storage.delete(`session:${sid}`);
      return false;
    }
    return true;
  }

  async revokeSession(sid: string): Promise<void> {
    await this.ctx.storage.delete(`session:${sid}`);
  }

  async reserveLogin(
    ip: string,
    now: number,
    windowMs: number,
    maxAttempts: number
  ): Promise<boolean> {
    const key = `login:${ip}`;
    let current = await this.ctx.storage.get<LoginRecord>(key);
    if (!current || current.resetAt <= now) {
      current = { attempts: 0, resetAt: now + windowMs };
    }
    if (current.attempts >= maxAttempts) {
      return false;
    }
    current.attempts += 1;
    await this.ctx.storage.put(key, current);
    await this.scheduleCleanup(current.resetAt);
    return true;
  }

  async clearLogin(ip: string): Promise<void> {
    await this.ctx.storage.delete(`login:${ip}`);
  }

  private async scheduleCleanup(timestampMs: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || timestampMs < current) {
      await this.ctx.storage.setAlarm(timestampMs);
    }
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    let next = Number.POSITIVE_INFINITY;
    const sessions = await this.ctx.storage.list<number>({
      prefix: "session:"
    });
    for (const [key, expSeconds] of sessions) {
      const expiresAt = expSeconds * 1000;
      if (expiresAt <= now) {
        await this.ctx.storage.delete(key);
      } else {
        next = Math.min(next, expiresAt);
      }
    }
    const logins = await this.ctx.storage.list<LoginRecord>({
      prefix: "login:"
    });
    for (const [key, record] of logins) {
      if (record.resetAt <= now) {
        await this.ctx.storage.delete(key);
      } else {
        next = Math.min(next, record.resetAt);
      }
    }
    if (Number.isFinite(next)) {
      await this.ctx.storage.setAlarm(next);
    }
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const id = env.AUTH_STATE.idFromName("global");
    const store = env.AUTH_STATE.get(id);
    return handleRequest(request, env, store);
  }
} satisfies ExportedHandler<Env>;
