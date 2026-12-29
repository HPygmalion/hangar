import type { HangarSourceOperator, NormalizedNode } from './types.js';

const MAX_PATTERN_LENGTH = 200;
const MAX_NAME_LENGTH = 256;
const VALID_OPS = new Set([
    'filter_exclude', 'filter_include', 'regex_replace', 'region_badge',
    'rename_template', 'sort', 'dedupe', 'remove_flag',
]);

export function validateOperators(input: unknown): HangarSourceOperator[] {
    if (!Array.isArray(input)) throw new Error('operators must be an array');
    return input.map((raw, index) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            throw new Error(`Operator #${index + 1} is invalid`);
        }
        const operator = raw as HangarSourceOperator;
        if (typeof operator.op !== 'string' || !VALID_OPS.has(operator.op)) {
            throw new Error(`Operator #${index + 1} has an unsupported op`);
        }
        if (operator.enabled !== undefined && typeof operator.enabled !== 'boolean') {
            throw new Error(`Operator #${index + 1} has an invalid enabled flag`);
        }
        for (const field of ['pattern', 'replacement', 'template', 'value', 'field', 'order'] as const) {
            if (operator[field] !== undefined && typeof operator[field] !== 'string') {
                throw new Error(`Operator #${index + 1} has an invalid ${field}`);
            }
        }
        if (operator.op === 'regex_replace') {
            compileSafeRegex(operator.pattern ?? '', true);
        } else if ((operator.op === 'filter_exclude' || operator.op === 'filter_include') && operator.pattern) {
            compileSafeRegex(operator.pattern);
        }
        if (operator.op === 'sort') {
            if (operator.field !== undefined && operator.field !== 'name' && operator.field !== 'country') {
                throw new Error(`Operator #${index + 1} has an invalid sort field`);
            }
            if (operator.order !== undefined && operator.order !== 'asc' && operator.order !== 'desc') {
                throw new Error(`Operator #${index + 1} has an invalid sort order`);
            }
        }
        return operator;
    });
}

function compileSafeRegex(pattern: string, global = false): RegExp {
    if (pattern.length > MAX_PATTERN_LENGTH) throw new Error('Operator pattern is too long');
    if (/\\[1-9]/.test(pattern)) throw new Error('Operator pattern must not use backreferences');
    // Reject the common catastrophic-backtracking shapes: nested quantifiers
    // such as (a+)+, (a*)*, ((a)+)+ and alternations under a quantifier.
    if (/\)\s*[*+]\s*\)\s*[*+]/.test(pattern) || /\([^()]*[*+][^()]*\)\s*[*+]/.test(pattern)) {
        throw new Error('Operator pattern has nested quantifiers');
    }
    if (/(\+(\s*\)\s*[*+])|\*\s*\)\s*[*+])/.test(pattern) || /\([^()]*\|[^()]*\)\s*[*+{]/.test(pattern)) {
        throw new Error('Operator pattern has nested quantifiers');
    }
    try {
        return new RegExp(pattern, global ? 'g' : '');
    } catch {
        throw new Error('Operator pattern is not a valid regular expression');
    }
}

export function sanitizeNodeName(name: string): string {
    return name.replace(/[\r\n\u0000-\u001F\u007F]+/g, ' ').trim();
}

function cleanName(name: string): string {
    const clean = sanitizeNodeName(name);
    return clean.length > MAX_NAME_LENGTH ? clean.slice(0, MAX_NAME_LENGTH) : clean;
}

export function applyOperators(nodes: NormalizedNode[], operators: HangarSourceOperator[]): NormalizedNode[] {
    let result = nodes.map(node => ({ ...node, name: cleanName(node.name) }));
    for (const operator of operators) {
        if (!operator || typeof operator !== 'object') continue;
        if (operator.enabled === false) continue;
        switch (operator.op) {
            case 'filter_exclude': {
                const regex = operator.pattern ? compileSafeRegex(operator.pattern) : null;
                const needle = (operator.value ?? operator.pattern ?? '').toLowerCase();
                result = result.filter(node => regex ? !regex.test(node.name) : !node.name.toLowerCase().includes(needle));
                break;
            }
            case 'filter_include': {
                const regex = operator.pattern ? compileSafeRegex(operator.pattern) : null;
                const needle = (operator.value ?? operator.pattern ?? '').toLowerCase();
                result = result.filter(node => regex ? regex.test(node.name) : node.name.toLowerCase().includes(needle));
                break;
            }
            case 'regex_replace': {
                const regex = compileSafeRegex(operator.pattern ?? '', true);
                const replacement = operator.replacement ?? '';
                result = result.map(node => {
                    regex.lastIndex = 0;
                    return { ...node, name: cleanName(node.name.replace(regex, replacement)) };
                });
                break;
            }
            case 'rename_template': {
                const template = operator.template ?? '{name}';
                result = result.map(node => ({
                    ...node,
                    name: cleanName(template
                        .replace(/\{name\}/g, node.name)
                        .replace(/\{country\}/g, node.country)
                        .replace(/\{proto\}/g, String(node.proxy.type ?? '')))
                }));
                break;
            }
            case 'region_badge': {
                const badge = operator.value ?? operator.template ?? '';
                if (badge) {
                    result = result.map(node => ({ ...node, name: cleanName(`${badge} ${node.country} ${node.name}`) }));
                } else {
                    result = result.map(node => ({ ...node, name: cleanName(`${node.country} ${node.name}`) }));
                }
                break;
            }
            case 'remove_flag': {
                result = result.map(node => ({
                    ...node,
                    name: cleanName(node.name.replace(/[\u{1F1E6}-\u{1F1FF}]{2}/gu, '').trim())
                }));
                break;
            }
            case 'sort': {
                const direction = operator.order === 'desc' ? -1 : 1;
                const field = operator.field ?? 'name';
                result = [...result].sort((a, b) => {
                    const av = field === 'country' ? a.country : a.name;
                    const bv = field === 'country' ? b.country : b.name;
                    return direction * av.localeCompare(bv);
                });
                break;
            }
            case 'dedupe': {
                const seen = new Set<string>();
                result = result.filter(node => {
                    if (seen.has(node.nodeKey)) return false;
                    seen.add(node.nodeKey);
                    return true;
                });
                break;
            }
            default:
                throw new Error(`Unsupported operator: ${(operator as HangarSourceOperator).op}`);
        }
    }
    return result;
}
