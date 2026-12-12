/**
 * The error-code shape a cell's own answer or the cell controller's export
 * code may carry, shared by the export view and Home's MCP channel. A leaf
 * module so both check one regex rather than a copy that could drift.
 */

// A format check over the closed upper-snake codes a cell reports, not a check of what one means.
export const ERROR_CODE_FORMAT = /^[A-Z][A-Z0-9_]{0,63}$/;
