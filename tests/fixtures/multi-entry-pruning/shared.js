export const shared = {};
export function live() { return shared; }
export function search() { return shared; }
export function unusedShared() { return 'SHARED_COLD'; }
