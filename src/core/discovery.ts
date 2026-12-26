import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import {
  DEFAULT_DISCOVERY_PORT,
  DISCOVERY_MAGIC,
  DiscoveryBeacon,
} from '../shared/protocol';

export class TeacherDiscoveryBroadcaster {
  private socket: dgram.Socket | null = null;
  private timer: NodeJS.Timeout | null = null;
  private readonly port: number;
  private readonly getPayload: () => Omit<DiscoveryBeacon, 'magic' | 'ts'>;

  constructor(
    getPayload: () => Omit<DiscoveryBeacon, 'magic' | 'ts'>,
    port = DEFAULT_DISCOVERY_PORT,
  ) {
    this.getPayload = getPayload;
    this.port = port;
  }

  start(intervalMs = 2500): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.socket) {
        resolve();
        return;
      }
      const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      socket.on('error', (err) => {
        if (!this.socket) reject(err);
      });
      socket.bind(0, () => {
        try {
          socket.setBroadcast(true);
        } catch {
          // Ignore broadcast flag errors on restricted virtual adapters
        }
        this.socket = socket;
        this.sendOnce();
        this.timer = setInterval(() => this.sendOnce(), intervalMs);
        resolve();
      });
    });
  }

  sendOnce(): void {
    if (!this.socket) return;
    const beacon: DiscoveryBeacon = {
      magic: DISCOVERY_MAGIC,
      ...this.getPayload(),
      ts: Date.now(),
    };
    const msg = Buffer.from(JSON.stringify(beacon), 'utf8');
    // Broadcast to LAN and also unicast to localhost so single-machine demo works seamlessly
    this.socket.send(msg, this.port, '255.255.255.255', () => {});
    this.socket.send(msg, this.port, '127.0.0.1', () => {});
  }

  stop(): Promise<void> {
    return new Promise((resolve) => {
      if (this.timer) {
        clearInterval(this.timer);
        this.timer = null;
      }
      if (!this.socket) {
        resolve();
        return;
      }
      const s = this.socket;
      this.socket = null;
      s.close(() => resolve());
    });
  }
}

export class StudentDiscoveryListener extends EventEmitter {
  private socket: dgram.Socket | null = null;
  private readonly port: number;
  private readonly rooms = new Map<string, DiscoveryBeacon>();
  private cleanupTimer: NodeJS.Timeout | null = null;

  constructor(port = DEFAULT_DISCOVERY_PORT) {
    super();
    this.port = port;
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.socket) {
        resolve();
        return;
      }
      const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      socket.on('error', (err) => {
        if (!this.socket) reject(err);
        else this.emit('error', err);
      });
      socket.on('message', (msg, rinfo) => {
        try {
          const parsed = JSON.parse(msg.toString('utf8')) as Partial<DiscoveryBeacon>;
          if (
            parsed.magic === DISCOVERY_MAGIC &&
            typeof parsed.roomName === 'string' &&
            typeof parsed.port === 'number'
          ) {
            const host =
              parsed.host && parsed.host !== '0.0.0.0' ? parsed.host : rinfo.address;
            const beacon: DiscoveryBeacon = {
              magic: DISCOVERY_MAGIC,
              roomName: parsed.roomName,
              teacherName: parsed.teacherName || '信息科技教师',
              host,
              port: parsed.port,
              studentCount: parsed.studentCount ?? 0,
              ts: Date.now(),
            };
            const key = `${beacon.host}:${beacon.port}`;
            this.rooms.set(key, beacon);
            this.emit('rooms', this.getRooms());
          }
        } catch {
          // Ignore malformed UDP packets
        }
      });
      socket.bind(this.port, () => {
        this.socket = socket;
        this.cleanupTimer = setInterval(() => {
          const now = Date.now();
          let removed = false;
          for (const [key, room] of this.rooms.entries()) {
            if (now - room.ts > 10000) {
              this.rooms.delete(key);
              removed = true;
            }
          }
          if (removed) {
            this.emit('rooms', this.getRooms());
          }
        }, 4000);
        resolve();
      });
    });
  }

  getRooms(): DiscoveryBeacon[] {
    return Array.from(this.rooms.values()).sort((a, b) => b.ts - a.ts);
  }

  stop(): Promise<void> {
    return new Promise((resolve) => {
      if (this.cleanupTimer) {
        clearInterval(this.cleanupTimer);
        this.cleanupTimer = null;
      }
      if (!this.socket) {
        resolve();
        return;
      }
      const s = this.socket;
      this.socket = null;
      s.close(() => resolve());
    });
  }
}
