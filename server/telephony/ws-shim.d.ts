declare module 'ws' {
  import type { IncomingMessage } from 'node:http';
  import type { Duplex } from 'node:stream';

  export interface WebSocketLike {
    readyState: number;
    OPEN: number;
    send(data: string | Buffer, cb?: (err?: Error) => void): void;
    close(code?: number, reason?: string): void;
    on(event: string, listener: (...args: any[]) => void): this;
  }

  export class WebSocketServer {
    constructor(options?: { noServer?: boolean; path?: string });
    handleUpgrade(
      req: IncomingMessage,
      socket: Duplex,
      head: Buffer,
      cb: (ws: WebSocketLike, req: IncomingMessage) => void,
    ): void;
    on(event: 'connection', cb: (ws: WebSocketLike, req: IncomingMessage) => void): this;
    emit(event: 'connection', ws: WebSocketLike, req: IncomingMessage): boolean;
    close(cb?: () => void): void;
  }
}
