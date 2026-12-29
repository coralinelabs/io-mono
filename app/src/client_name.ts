/** The installed client can be Io Next. The workspace, installer and addresses still belong to Io. */
export const clientName = (next?: boolean): string => next === true ? "Io Next" : "Io";

declare const __IO_NEXT__: boolean | undefined;
export const NEXT_CLIENT = typeof __IO_NEXT__ === "boolean" && __IO_NEXT__;
export const CLIENT_NAME = clientName(NEXT_CLIENT);
