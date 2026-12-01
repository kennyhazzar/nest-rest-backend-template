export interface QueueMailPayload {
  to: string;
  subject: string;
  template: string;
  context: Record<string, unknown>;
}

export abstract class AuthMailPort {
  abstract queueMail(payload: QueueMailPayload): Promise<void>;
}
