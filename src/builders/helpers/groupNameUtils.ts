/**
 * Group name normalization utilities
 * Handles various Unicode space characters and whitespace normalization
 */

/**
 * Normalize a group name for consistent comparison
 * Handles various Unicode space characters (NBSP, em-space, ideographic space, etc.)
 * @param {string} name - Group name to normalize
 * @returns {string} - Normalized group name
 */
export function normalizeGroupName(name: unknown): string {
    if (typeof name !== 'string') return name as string;
    // Replace all types of whitespace (including Unicode spaces) with regular space, then trim
    return name.replace(/[\s\u00A0\u2000-\u200B\u3000]+/g, ' ').trim();
}

/**
 * Check if two group names are equivalent after normalization
 * @param {string} a - First group name
 * @param {string} b - Second group name
 * @returns {boolean} - True if names are equivalent
 */
export function isSameGroupName(a: unknown, b: unknown): boolean {
    return normalizeGroupName(a) === normalizeGroupName(b);
}

/**
 * Find a group by name using normalized comparison
 * @param {Array} groups - Array of group objects
 * @param {string} name - Group name to find
 * @returns {object|undefined} - Found group or undefined
 */
export function findGroupByName<T extends { name?: unknown } = { name?: unknown }>(
    groups: unknown,
    name: unknown
): T | undefined {
    if (!Array.isArray(groups)) return undefined;
    const normName = normalizeGroupName(name);
    return groups.find(g => g && normalizeGroupName(g.name) === normName) as T | undefined;
}

/**
 * Find index of a group by name using normalized comparison
 * @param {Array} groups - Array of group objects
 * @param {string} name - Group name to find
 * @returns {number} - Index of the group, or -1 if not found
 */
export function findGroupIndexByName(groups: unknown, name: unknown): number {
    if (!Array.isArray(groups)) return -1;
    const normName = normalizeGroupName(name);
    return groups.findIndex(g => g && normalizeGroupName(g.name) === normName);
}
