export const PROVENANCE_HEADER: "x-luminara-provenance";
export const PROVENANCE_VERSION: "1.0.0";

export function isAgentId(id: unknown): boolean;
export function isHumanOwnerId(id: unknown): boolean;
export function envelopeShapeOk(envelope: unknown): boolean;
export function authorityConsistent(envelope: unknown): boolean;
export function envelopeCanApprove(envelope: unknown): boolean;
export function hashBody(rawBody: string): Promise<string>;
export function parseProvenanceHeader(header: string | null): Record<string, unknown> | null;
export function encodeProvenanceHeader(envelope: unknown): string;
