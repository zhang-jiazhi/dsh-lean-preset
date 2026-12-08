/**
 * @local/dsh-lean-tool-labels - host half.
 *
 * The labels are a native web-client contribution: the client face registers
 * keyed `tool.call.toolview` entries for the two tools the lean preset owns, so
 * their rows read as a short summary rather than the generic row's argument
 * JSON. This host half owns no services; it exists because the client module
 * graph is composed from mounted host plugins declaring `dsh.client`.
 *
 * @module dsh-lean-tool-labels
 */
import type { Context } from '@deepseek-ai/cordis';
/** Stable cordis plugin name. */
export declare const name = "lean-tool-labels";
/** No host services required. */
export declare const inject: string[];
/**
 * No host-side work: rendering lives entirely in the client face.
 * @param _ctx - host root context (unused).
 */
export declare function apply(_ctx: Context): void;
