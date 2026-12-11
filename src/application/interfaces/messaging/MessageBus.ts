export interface ApplicationMessage {
  type: string;
  requestId?: string;
  payload?: unknown;
  /** Commands carry their own top-level fields (e.g. `captureId`, `filename`). */
  [field: string]: unknown;
}

export interface OffscreenMessage {
  target: 'offscreen';
  action: string;
  requestId?: string;
  payload?: unknown;
}

export type ExtensionMessage = ApplicationMessage | OffscreenMessage;

// Handlers declare their own payload type; `any` keeps them assignable under strictFunctionTypes.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type MessageHandler = (payload: any, senderId?: string) => Promise<unknown> | unknown;

export interface MessageBus {
  send(message: ExtensionMessage): void;
  request<TResponse>(message: ExtensionMessage): Promise<TResponse>;
  listen(typeOrAction: string, handler: MessageHandler): () => void;
}
