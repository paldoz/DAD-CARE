export type CustomerStatusSearch = 'active' | 'inactive' | null;

/**
 * Parses a Customers Page search query for exact status keywords.
 * Case-insensitive and whitespace-trimmed.
 * Returns 'inactive' for "inactive", 'active' for "active", or null for normal search.
 */
export function parseCustomerStatusSearch(raw: string | null | undefined): CustomerStatusSearch {
    if (!raw) return null;
    const normalized = raw.trim().toLowerCase();
    if (normalized === 'inactive') return 'inactive';
    if (normalized === 'active') return 'active';
    return null;
}

export interface CustomerStatusCounts {
    active: number;
    inactive: number;
    hiddenActive?: number;
}
