import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface RecordedRequest { method: string; url: string; headers: http.IncomingHttpHeaders; body: any; rawBody: string }
export interface MockServer { url: string; requests: RecordedRequest[]; close(): Promise<void> }
export type Handler = (req: RecordedRequest, res: http.ServerResponse) => void | Promise<void>;

export async function startServer(handler: Handler): Promise<MockServer> {
  const requests: RecordedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let body: any = undefined;
      try { body = rawBody ? JSON.parse(rawBody) : undefined; } catch { /* non-json */ }
      const rec: RecordedRequest = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body, rawBody };
      requests.push(rec);
      try { await handler(rec, res); } catch (e) { res.statusCode = 500; res.end(String(e)); }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}`, requests, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }) };
}

export function ndjson(res: http.ServerResponse, lines: unknown[], splitAt?: number) {
  res.setHeader('content-type', 'application/x-ndjson');
  const text = lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
  if (splitAt) { res.write(text.slice(0, splitAt)); setTimeout(() => res.end(text.slice(splitAt)), 10); } else res.end(text);
}

export function sse(res: http.ServerResponse, events: Array<{ event?: string; data: unknown } | string>) {
  res.setHeader('content-type', 'text/event-stream');
  for (const e of events) {
    if (typeof e === 'string') { res.write(`data: ${e}\n\n`); continue; }
    res.write(`${e.event ? `event: ${e.event}\n` : ''}data: ${JSON.stringify(e.data)}\n\n`);
  }
  res.end();
}

export function json(res: http.ServerResponse, obj: unknown, status = 200) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(obj));
}
