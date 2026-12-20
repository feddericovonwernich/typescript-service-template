import type { EventMessage } from "./contract.js";

export interface MessageHandler<UnitOfWork> {
  handle: (event: EventMessage, unitOfWork: UnitOfWork) => Promise<void>;
}
export class HandlerFailure extends Error {
  constructor(cause: unknown) {
    super("Message handler failed", { cause });
  }
}
