export const BIG_ID: string;
export const BIG_ROLES: string[];
export const ORC_SID: string;
export function uidOf(i: number): string;
export function didOf(i: number): string;
export function sidOf(role: string, gen: number): string;
export function bigDocs(scale?: number, status?: string, id?: string): Record<string, unknown>;
export function closedRun(docs: Record<string, unknown>, id?: string): Record<string, unknown>;
