/** @jsxRuntime automatic */
/** @jsxImportSource hono/jsx */
/**
 * Compatibility shim: the design system, shell and client helpers now live
 * in ./ui/*. New code should import from those modules directly.
 */
export { Shell, HangarLogo, ICONS } from './ui/shell.js';
export { CLIENT_SCRIPT } from './ui/client.js';
export { CSS } from './ui/css.js';

export function CountryBadge(props: { code: string }) {
    return <span class="badge">{props.code}</span>;
}
