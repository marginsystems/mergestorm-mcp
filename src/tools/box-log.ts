import type { WriteStream } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { stripVTControlCharacters } from "node:util";

const NEWLINE = 0x0a;
const LINE_SEARCH_BYTES = 2_000;

export type LogPart = { text: string; from: number; to: number; total: number };

function isUtf8Continuation(byte: number | undefined): boolean {
  return byte !== undefined && (byte & 0xc0) === 0x80;
}

function startOfNextLine(data: Buffer): number {
  const newline = data.subarray(0, LINE_SEARCH_BYTES).indexOf(NEWLINE);
  if (newline >= 0 && newline + 1 < data.length) return newline + 1;
  let start = 0;
  while (start < 3 && isUtf8Continuation(data[start])) start += 1;
  return start;
}

function endOfLastLine(data: Buffer): number {
  const newline = data.lastIndexOf(NEWLINE);
  if (newline >= data.length - LINE_SEARCH_BYTES && newline > 0) return newline + 1;
  let lead = data.length - 1;
  while (lead > data.length - 4 && isUtf8Continuation(data[lead])) lead -= 1;
  return lead > 0 && (data[lead]! & 0xc0) === 0xc0 ? lead : data.length;
}

export class BoxLog {
  private constructor(
    readonly file: string,
    private readonly handle: FileHandle,
    readonly sink: WriteStream,
  ) {}

  static async create(file: string): Promise<BoxLog> {
    const handle = await open(file, "wx+", 0o600);
    return new BoxLog(file, handle, handle.createWriteStream({ autoClose: false }));
  }

  get total(): number {
    return this.sink.bytesWritten;
  }

  async readFrom(offset: number, maxBytes: number): Promise<LogPart> {
    const total = this.total;
    const from = Math.min(offset, total);
    const data = await this.bytes(from, Math.min(maxBytes, total - from));
    const length = from + data.length < total ? endOfLastLine(data) : data.length;
    return this.part(data.subarray(0, length), from, total);
  }

  async readEnd(maxBytes: number): Promise<LogPart> {
    const total = this.total;
    const from = Math.max(0, total - maxBytes);
    const data = await this.bytes(from, total - from);
    const skipped = from > 0 ? startOfNextLine(data) : 0;
    return this.part(data.subarray(skipped), from + skipped, total);
  }

  async close(): Promise<void> {
    await this.handle.close();
  }

  private part(data: Buffer, from: number, total: number): LogPart {
    return { text: stripVTControlCharacters(data.toString("utf8")), from, to: from + data.length, total };
  }

  private async bytes(from: number, length: number): Promise<Buffer> {
    const { buffer, bytesRead } = await this.handle.read(Buffer.alloc(length), 0, length, from);
    return buffer.subarray(0, bytesRead);
  }
}
