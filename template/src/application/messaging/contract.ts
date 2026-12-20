export interface EventMessage {
  id: string;
  type: string;
  payload: Buffer;
}

export function validateEvent(event: EventMessage): void {
  for (const value of [event.id, event.type]) {
    if (
      value === "" ||
      value.includes("\0") ||
      Buffer.byteLength(value, "utf8") > 255
    ) {
      throw new Error(
        "Message ID and type must be nonempty AMQP short strings",
      );
    }
  }
  if (event.type.includes("*") || event.type.includes("#")) {
    throw new Error("Event type must be a concrete topic");
  }
}

export function queueNames(identity: string): {
  primary: string;
  retry: string;
  dead: string;
} {
  if (identity.length > 214 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(identity))
    throw new Error("Invalid service identity");
  const primary = `service.${identity}.messages`;
  return { primary, retry: `${primary}.retry`, dead: `${primary}.dead` };
}
