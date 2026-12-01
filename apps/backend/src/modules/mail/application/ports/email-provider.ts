export interface EmailAddress {
  readonly address: string;
  readonly name?: string;
}

/** Content only: transports must never resolve paths, URLs or arbitrary streams. */
export interface EmailAttachment {
  readonly filename: string;
  readonly content: Uint8Array;
  readonly contentType?: string;
  readonly contentId?: string;
}

export interface EmailMessage {
  readonly from?: EmailAddress;
  readonly to: readonly EmailAddress[];
  readonly cc?: readonly EmailAddress[];
  readonly bcc?: readonly EmailAddress[];
  readonly replyTo?: readonly EmailAddress[];
  readonly subject: string;
  readonly html?: string;
  readonly text?: string;
  readonly attachments?: readonly EmailAttachment[];
  readonly correlationId?: string;
  readonly templateIdentifier?: string;
  /** Optional for future adapters; unsupported keys must be rejected, never ignored. */
  readonly idempotencyKey?: string;
}

export type EmailFailureCode =
  | 'invalid_message'
  | 'unsupported_idempotency'
  | 'cancelled'
  | 'shutdown'
  | 'timeout'
  | 'unavailable'
  | 'authentication'
  | 'provider_rejected'
  | 'connection_lost'
  | 'provider_error';

export interface EmailRecipientRejection {
  readonly address: string;
  readonly kind: 'temporary' | 'permanent' | 'unknown';
}

export type EmailSendResult =
  | {
      readonly outcome: 'accepted';
      /** Transport acceptance is not evidence of delivery or absence of a later bounce. */
      readonly delivery: 'unconfirmed';
      readonly messageId: string;
      readonly accepted: readonly string[];
      readonly rejected: readonly EmailRecipientRejection[];
    }
  | {
      readonly outcome: 'rejected';
      readonly kind: 'temporary' | 'permanent';
      readonly code: EmailFailureCode;
    }
  | {
      /** The server may have accepted the message. Retrying can duplicate it. */
      readonly outcome: 'unknown';
      readonly code: EmailFailureCode;
    };

export abstract class EmailProvider {
  abstract readonly capabilities: {
    readonly cancellation: 'in-flight' | 'before-dispatch' | 'none';
    readonly idempotency: boolean;
  };

  abstract send(message: EmailMessage, options?: { readonly signal?: AbortSignal }): Promise<EmailSendResult>;
}

export class EmailSubmissionError extends Error {
  constructor(public readonly result: EmailSendResult) {
    super(
      result.outcome === 'accepted'
        ? 'email.partial_rejection'
        : result.outcome === 'rejected'
          ? `email.rejected.${result.kind}.${result.code}`
          : `email.unknown.${result.code}`,
    );
    this.name = 'EmailSubmissionError';
  }
}
