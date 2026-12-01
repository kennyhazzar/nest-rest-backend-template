import { createServer, Server, Socket } from 'node:net';

export interface SmtpFixtureOptions {
  readonly rejectRecipient?: { readonly address: string; readonly status: 450 | 550 };
  readonly finalReply?: 'accept' | 'stall' | 'disconnect';
  readonly stallGreeting?: boolean;
}

/** Local socket fixture only. It never relays or persists messages, headers or bodies. */
export class SmtpFixture {
  private readonly sockets = new Set<Socket>();
  private readonly server: Server;
  private onData!: () => void;
  private onConnection!: () => void;
  readonly dataReceived = new Promise<void>((resolve) => {
    this.onData = resolve;
  });
  readonly connected = new Promise<void>((resolve) => {
    this.onConnection = resolve;
  });
  port = 0;
  recipientCount = 0;
  sawBccHeader = false;

  constructor(private readonly options: SmtpFixtureOptions = {}) {
    this.server = createServer((socket) => {
      this.sockets.add(socket);
      this.onConnection();
      socket.on('error', () => {
        /* An intentionally cancelled owned connection may reset. */
      });
      socket.once('close', () => this.sockets.delete(socket));
      socket.setEncoding('utf8');
      if (!options.stallGreeting) socket.write('220 controlled.test ESMTP\r\n');
      let buffer = '';
      let receiving = false;
      let readingHeaders = false;
      socket.on('data', (data: string) => {
        buffer += data;
        if (buffer.length > 2 * 1024 * 1024) {
          socket.destroy();
          return;
        }
        while (buffer.includes('\r\n')) {
          const end = buffer.indexOf('\r\n');
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          if (receiving) {
            if (readingHeaders && /^bcc:/i.test(line)) this.sawBccHeader = true;
            if (line === '') readingHeaders = false;
            if (line === '.') {
              receiving = false;
              this.onData();
              if (this.options.finalReply === 'disconnect') socket.destroy();
              else if (this.options.finalReply !== 'stall') socket.write('250 2.0.0 accepted\r\n');
            }
            continue;
          }
          if (/^(EHLO|HELO) /i.test(line)) socket.write('250-controlled.test\r\n250 SIZE 2097152\r\n');
          else if (/^MAIL FROM:/i.test(line)) socket.write('250 2.1.0 sender accepted\r\n');
          else if (/^RCPT TO:/i.test(line)) {
            this.recipientCount++;
            const rejected = options.rejectRecipient;
            socket.write(
              rejected && line.includes(`<${rejected.address}>`)
                ? `${rejected.status} controlled recipient rejection\r\n`
                : '250 2.1.5 recipient accepted\r\n',
            );
          } else if (line === 'DATA') {
            receiving = true;
            readingHeaders = true;
            socket.write('354 send message\r\n');
          } else if (line === 'QUIT') socket.end('221 bye\r\n');
          else socket.write('250 ok\r\n');
        }
      });
    });
  }

  async start(): Promise<this> {
    await new Promise<void>((resolve, reject) => {
      const failed = (error: Error) => reject(error);
      this.server.once('error', failed);
      this.server.listen(0, '127.0.0.1', () => {
        this.server.removeListener('error', failed);
        resolve();
      });
    });
    const address = this.server.address();
    if (!address || typeof address === 'string') throw new Error('Owned SMTP fixture did not bind');
    this.port = address.port;
    return this;
  }

  async waitForNoConnections(): Promise<void> {
    const deadline = Date.now() + 3000;
    while (this.sockets.size) {
      if (Date.now() >= deadline) throw new Error('Owned SMTP connection did not close');
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
  }

  async waitForData(): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.dataReceived,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Owned SMTP DATA was not reached')), 3000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve, reject) => this.server.close((error) => (error ? reject(error) : resolve())));
    await this.waitForNoConnections();
  }
}
