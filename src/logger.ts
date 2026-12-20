export type Level = 'error' | 'warn' | 'info' | 'debug';
const RANK: Record<Level, number> = { error: 0, warn: 1, info: 2, debug: 3 };

export interface Sink {
  write(line: string): void;
}

export function fmtErr(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export class Logger {
  level: Level = 'info';
  private sinks: Sink[] = [];
  private secrets = new Set<string>();
  private ring: string[] = [];

  addSink(s: Sink) {
    this.sinks.push(s);
  }
  setLevel(l: string) {
    if (l in RANK) this.level = l as Level;
  }
  /** Values registered here are replaced with *** in every log line. */
  addSecret(v?: string) {
    if (v && v.length >= 6) this.secrets.add(v);
  }
  redact(text: string): string {
    let out = text;
    for (const s of this.secrets) out = out.split(s).join('***');
    return out
      .replace(/(Bearer\s+)[A-Za-z0-9._~+\/=-]{8,}/gi, '$1***')
      .replace(/((?:api[_-]?key|token|secret|password)["']?\s*[:=]\s*["']?)[^\s"',}]{6,}/gi, '$1***');
  }
  private emit(level: Level, scope: string, msg: string, data?: unknown) {
    let line = `${new Date().toISOString()} [${level.toUpperCase().padEnd(5)}] [${scope}] ${msg}`;
    if (data !== undefined) {
      let d: string;
      try {
        d = typeof data === 'string' ? data : JSON.stringify(data);
      } catch {
        d = String(data);
      }
      if (d.length > 2000) d = d.slice(0, 2000) + '…';
      line += ' ' + d;
    }
    line = this.redact(line);
    // The ring buffer keeps every level so diagnostics can include debug lines.
    this.ring.push(line);
    if (this.ring.length > 800) this.ring.splice(0, this.ring.length - 800);
    if (RANK[level] <= RANK[this.level]) {
      for (const s of this.sinks) {
        try {
          s.write(line);
        } catch {
          /* never let logging break the extension */
        }
      }
    }
  }
  error(scope: string, msg: string, data?: unknown) { this.emit('error', scope, msg, data); }
  warn(scope: string, msg: string, data?: unknown) { this.emit('warn', scope, msg, data); }
  info(scope: string, msg: string, data?: unknown) { this.emit('info', scope, msg, data); }
  debug(scope: string, msg: string, data?: unknown) { this.emit('debug', scope, msg, data); }
  recent(n = 100): string[] {
    return this.ring.slice(-n);
  }
}

export const log = new Logger();
