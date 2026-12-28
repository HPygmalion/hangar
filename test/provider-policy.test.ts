import { describe, it, expect } from 'vitest';
import { providerUseForGroup } from '../src/builders/helpers/providerPolicy.js';
import { outboundDefaultMember, withDefaultMember } from '../src/builders/helpers/groupBuilder.js';

describe('providerUseForGroup', () => {
    const names = ['p1', 'p2'];

    it.each(['auto-select', 'manual-switch', 'country'])('%s always references providers', (kind) => {
        expect(providerUseForGroup({ kind, groupByCountry: true, providerNames: names })).toEqual(names);
        expect(providerUseForGroup({ kind, groupByCountry: false, providerNames: names })).toEqual(names);
    });

    it.each(['node-select', 'outbound', 'custom-rule', 'fallback'])('%s references providers only in flat mode', (kind) => {
        expect(providerUseForGroup({ kind, groupByCountry: true, providerNames: names })).toEqual([]);
        expect(providerUseForGroup({ kind, groupByCountry: false, providerNames: names })).toEqual(names);
    });

    it('returns [] without providers and deduplicates names', () => {
        expect(providerUseForGroup({ kind: 'auto-select', providerNames: [] })).toEqual([]);
        expect(providerUseForGroup({ kind: 'auto-select', providerNames: ['p1', 'p1', ''] })).toEqual(['p1']);
    });
});

describe('default member policy', () => {
    it('maps built-in outbounds to their default member', () => {
        expect(outboundDefaultMember('Private')).toBe('DIRECT');
        expect(outboundDefaultMember('Location:CN')).toBe('DIRECT');
        expect(outboundDefaultMember('Microsoft')).toBe('DIRECT');
        expect(outboundDefaultMember('Apple')).toBe('DIRECT');
        expect(outboundDefaultMember('Ad Block')).toBe('REJECT');
        expect(outboundDefaultMember('Google')).toBeNull();
    });

    it('moves the preferred member to the front, case-insensitively for DIRECT/REJECT', () => {
        expect(withDefaultMember(['A', 'DIRECT', 'REJECT'], 'DIRECT')).toEqual(['DIRECT', 'A', 'REJECT']);
        expect(withDefaultMember(['A', 'REJECT'], 'reject')).toEqual(['REJECT', 'A']);
        expect(withDefaultMember(['A', 'B'], 'B')).toEqual(['B', 'A']);
        expect(withDefaultMember(['A', 'B'], 'MISSING')).toEqual(['A', 'B']);
        expect(withDefaultMember(['A', 'B'], null)).toEqual(['A', 'B']);
    });
});
