// A small in-memory stand-in for the Upstash client, covering only the
// commands the code under test uses. Time comes from `clock.now` so tests can
// move it. Not a Redis emulator: values are stored as given (the real client
// JSON-encodes objects and parses JSON-looking strings on the way back).
import type { Redis } from "@upstash/redis";

type Entry = { value: unknown; expiresAt?: number };

export class FakeRedis {
  data = new Map<string, Entry>();
  /** Every command run, by name, for "how many commands" assertions. */
  calls: string[] = [];
  clock = { now: 0 };
  /** Set to make the next command (by name) throw once. */
  failNext = new Set<string>();

  private live(key: string): Entry | undefined {
    const e = this.data.get(key);
    if (e?.expiresAt != null && e.expiresAt <= this.clock.now) {
      this.data.delete(key);
      return undefined;
    }
    return e;
  }
  private track(name: string) {
    this.calls.push(name);
    if (this.failNext.delete(name)) throw new Error(`fake ${name} failure`);
  }
  private list(key: string): unknown[] {
    const e = this.live(key);
    if (!e) return [];
    return e.value as unknown[];
  }
  private setList(key: string, items: unknown[]) {
    if (!items.length) this.data.delete(key);
    else this.data.set(key, { value: items, expiresAt: this.live(key)?.expiresAt });
  }

  async get(key: string) {
    this.track("get");
    return this.live(key)?.value ?? null;
  }
  async mget(...keys: (string | string[])[]) {
    this.track("mget");
    return keys.flat().map((k) => this.live(k)?.value ?? null);
  }
  async set(key: string, value: unknown, opts: { nx?: boolean; xx?: boolean; ex?: number; px?: number } = {}) {
    this.track("set");
    const exists = this.live(key) != null;
    if (opts.nx && exists) return null;
    if (opts.xx && !exists) return null;
    const ttl = opts.px ?? (opts.ex != null ? opts.ex * 1000 : undefined);
    this.data.set(key, { value, expiresAt: ttl != null ? this.clock.now + ttl : undefined });
    return "OK";
  }
  async getdel(key: string) {
    this.track("getdel");
    const v = this.live(key)?.value ?? null;
    this.data.delete(key);
    return v;
  }
  async del(...keys: string[]) {
    this.track("del");
    let n = 0;
    for (const k of keys) if (this.live(k) && this.data.delete(k)) n++;
    return n;
  }
  async incr(key: string) {
    this.track("incr");
    const e = this.live(key);
    const n = Number(e?.value ?? 0) + 1;
    this.data.set(key, { value: n, expiresAt: e?.expiresAt });
    return n;
  }
  async expire(key: string, s: number) {
    this.track("expire");
    const e = this.live(key);
    if (!e) return 0;
    e.expiresAt = this.clock.now + s * 1000;
    return 1;
  }
  async pexpire(key: string, ms: number) {
    this.track("pexpire");
    const e = this.live(key);
    if (!e) return 0;
    e.expiresAt = this.clock.now + ms;
    return 1;
  }
  async pttl(key: string) {
    const e = this.live(key);
    return !e ? -2 : e.expiresAt == null ? -1 : e.expiresAt - this.clock.now;
  }
  async rpush(key: string, ...items: unknown[]) {
    this.track("rpush");
    const l = [...this.list(key), ...items];
    this.setList(key, l);
    return l.length;
  }
  async lpush(key: string, ...items: unknown[]) {
    this.track("lpush");
    const l = [...this.list(key)];
    for (const i of items) l.unshift(i);
    this.setList(key, l);
    return l.length;
  }
  private range(l: unknown[], start: number, stop: number) {
    const n = l.length;
    const s = start < 0 ? Math.max(0, n + start) : start;
    const e = stop < 0 ? n + stop : Math.min(stop, n - 1);
    return s > e ? [] : l.slice(s, e + 1);
  }
  async lrange(key: string, start: number, stop: number) {
    this.track("lrange");
    return this.range(this.list(key), start, stop);
  }
  async ltrim(key: string, start: number, stop: number) {
    this.track("ltrim");
    this.setList(key, this.range(this.list(key), start, stop));
    return "OK";
  }
  async llen(key: string) {
    this.track("llen");
    return this.list(key).length;
  }
  async lindex(key: string, i: number) {
    this.track("lindex");
    const l = this.list(key);
    return l.at(i) ?? null;
  }
  async lrem(key: string, _count: number, value: unknown) {
    this.track("lrem");
    const l = this.list(key);
    const kept = l.filter((v) => JSON.stringify(v) !== JSON.stringify(value));
    this.setList(key, kept);
    return l.length - kept.length;
  }
  async sadd(key: string, ...members: unknown[]) {
    this.track("sadd");
    const s = new Set((this.live(key)?.value as unknown[]) ?? []);
    const before = s.size;
    for (const m of members) s.add(m);
    this.data.set(key, { value: [...s], expiresAt: this.live(key)?.expiresAt });
    return s.size - before;
  }
  async smismember(key: string, members: unknown[]) {
    this.track("smismember");
    const s = new Set((this.live(key)?.value as unknown[]) ?? []);
    return members.map((m) => (s.has(m) ? 1 : 0));
  }
  async sismember(key: string, member: unknown) {
    this.track("sismember");
    return new Set((this.live(key)?.value as unknown[]) ?? []).has(member) ? 1 : 0;
  }

  async hset(key: string, fields: Record<string, unknown>) {
    this.track("hset");
    const h = { ...((this.live(key)?.value as Record<string, unknown>) ?? {}) };
    const added = Object.keys(fields).filter((f) => !(f in h)).length;
    Object.assign(h, fields);
    this.data.set(key, { value: h, expiresAt: this.live(key)?.expiresAt });
    return added;
  }
  async hget(key: string, field: string) {
    this.track("hget");
    return (this.live(key)?.value as Record<string, unknown> | undefined)?.[field] ?? null;
  }
  async hsetnx(key: string, field: string, value: unknown) {
    this.track("hsetnx");
    if (((this.live(key)?.value as Record<string, unknown> | undefined) ?? {})[field] !== undefined) return 0;
    await this.hset(key, { [field]: value });
    return 1;
  }
  async hgetall(key: string) {
    this.track("hgetall");
    const h = this.live(key)?.value as Record<string, unknown> | undefined;
    return h && Object.keys(h).length ? { ...h } : null;
  }
  async hdel(key: string, ...fields: string[]) {
    this.track("hdel");
    const h = { ...((this.live(key)?.value as Record<string, unknown>) ?? {}) };
    let n = 0;
    for (const f of fields) if (f in h) (delete h[f], n++);
    if (Object.keys(h).length) this.data.set(key, { value: h, expiresAt: this.live(key)?.expiresAt });
    else this.data.delete(key);
    return n;
  }

  /**
   * Only compare-and-act scripts like gpu-lease.ts's: KEYS[1] must hold
   * ARGV[1], then pexpire it by ARGV[2] or del every key.
   */
  async eval(script: string, keys: string[], args: unknown[]) {
    this.track("eval");
    const owned = this.live(keys[0])?.value === args[0];
    if (/pexpire/.test(script)) {
      if (!owned) return 0;
      this.live(keys[0])!.expiresAt = this.clock.now + Number(args[1]);
      return 1;
    }
    if (/redis\.call\("del"/.test(script)) {
      if (!owned) return 0;
      for (const k of keys) this.data.delete(k);
      return 1;
    }
    throw new Error("fake eval: unknown script");
  }

  /** multi() and pipeline(): queue commands, run them in order on exec(). */
  multi() {
    return this.batch("multi");
  }
  pipeline() {
    return this.batch("pipeline");
  }
  private batch(kind: string) {
    const queued: (() => Promise<unknown>)[] = [];
    const self = this;
    const proxy: Record<string, unknown> = new Proxy(
      {},
      {
        get(_t, name: string) {
          if (name === "exec")
            return async () => {
              self.calls.push(kind);
              const out: unknown[] = [];
              for (const q of queued) out.push(await q());
              return out;
            };
          return (...args: unknown[]) => {
            const fn = (self as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[name];
            if (typeof fn !== "function") throw new Error(`fake ${kind}: no ${name}`);
            queued.push(() => fn.apply(self, args));
            return proxy;
          };
        },
      },
    );
    return proxy;
  }

  asRedis(): Redis {
    return this as unknown as Redis;
  }
}
