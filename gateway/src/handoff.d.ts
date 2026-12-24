export const HANDOFF_VERSION: "1.0.0";

export function assignmentShapeOk(assignment: unknown): boolean;
export function eventShapeOk(event: unknown): boolean;
export function receiptShapeOk(receipt: unknown): boolean;
export function verifyHistory(history: unknown, secret: string): Promise<{ ok: boolean; reason?: string; tip?: string }>;
export function verifyAssignment(assignment: unknown, secret: string): Promise<{ ok: boolean; reason?: string }>;
export function verifyHandoffReceipt(receipt: unknown, secret: string): Promise<{ ok: boolean; reason?: string }>;
