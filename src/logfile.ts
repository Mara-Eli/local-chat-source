import * as fs from 'fs';
import * as path from 'path';
import type { Sink } from './logger';

/** Appends log lines to a file and keeps one rotated backup (<file>.1). */
export class FileSink implements Sink {
  private q: Promise<void> = Promise.resolve();

  constructor(readonly file: string, private maxBytes = 1_000_000) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
    } catch {
      /* ignore */
    }
  }

  write(line: string) {
    this.q = this.q.then(() => this.append(line)).catch(() => {});
  }

  private async append(line: string) {
    try {
      const st = await fs.promises.stat(this.file);
      if (st.size > this.maxBytes) await fs.promises.rename(this.file, this.file + '.1');
    } catch {
      /* file does not exist yet */
    }
    await fs.promises.appendFile(this.file, line + '\n');
  }

  flush() {
    return this.q;
  }
}
