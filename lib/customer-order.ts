/**
 * Canonical Global Active Customer Ordering & Slot-Preserving Rotation (Method 1)
 *
 * Single Source of Truth shared between:
 *  - Frontend UI (Daily Book & Customers pages)
 *  - Backend API (/api/customers/reorder, /api/daily-book-init)
 *
 * Rules:
 *  1. Global active customers = all customers where deleted_at IS NULL.
 *     (Includes is_unassignable and is_kabarka customers; excludes soft-deleted.)
 *  2. Deterministic sort order:
 *       a) Numeric customer_code ascending (non-numeric placed at end)
 *       b) name ascending
 *       c) id ascending
 *  3. Global active position is 1-based (1..N) in that sorted active list.
 *  4. Slot-preserving rotation (Method 1):
 *       - Soft-deleted customers are NEVER modified.
 *       - Only the active slice between [min(fromPos, targetPos) .. max(fromPos, targetPos)]
 *         rotates among its own existing numeric customer_code slots.
 */

export interface OrderableCustomer {
    id: string;
    name?: string | null;
    customer_code: string;
    deleted_at?: string | Date | null;
    is_kabarka?: boolean | null;
    is_unassignable?: boolean | null;
}

export interface SlotRotationUpdate {
    id: string;
    name: string;
    oldCode: string;
    newCode: string;
    fromPosition: number;
    toPosition: number;
}

export interface SlotRotationResult {
    changed: boolean;
    fromPosition: number;
    targetPosition: number;
    totalActive: number;
    oldCode: string;
    newCode: string;
    updates: SlotRotationUpdate[];
}

const NUMERIC_CODE_RE = /^\d+$/;

export function parseNumericCustomerCode(code: string | null | undefined): number {
    if (!code) return Number.MAX_SAFE_INTEGER;
    const trimmed = String(code).trim();
    if (!NUMERIC_CODE_RE.test(trimmed)) return Number.MAX_SAFE_INTEGER;
    const n = parseInt(trimmed, 10);
    return Number.isSafeInteger(n) ? n : Number.MAX_SAFE_INTEGER;
}

/**
 * Canonical global comparator matching PostgreSQL:
 *   ORDER BY CASE WHEN customer_code ~ '^[0-9]+$' THEN customer_code::int ELSE 999999 END ASC,
 *            name ASC, id ASC
 */
export function compareCustomersByGlobalOrder(a: OrderableCustomer, b: OrderableCustomer): number {
    const codeA = parseNumericCustomerCode(a.customer_code);
    const codeB = parseNumericCustomerCode(b.customer_code);
    if (codeA !== codeB) return codeA - codeB;

    const nameA = (a.name || '').toLowerCase();
    const nameB = (b.name || '').toLowerCase();
    if (nameA < nameB) return -1;
    if (nameA > nameB) return 1;

    return (a.id || '').localeCompare(b.id || '');
}

/**
 * Builds the canonical 1-based global active position map over non-deleted customers.
 */
export function buildGlobalActivePositionMap<T extends OrderableCustomer>(customers: T[]) {
    const orderedActive = customers
        .filter((c) => !c.deleted_at)
        .slice()
        .sort(compareCustomersByGlobalOrder);

    const positionById = new Map<string, number>();
    orderedActive.forEach((c, idx) => {
        positionById.set(c.id, idx + 1);
    });

    return {
        orderedActive,
        positionById,
        totalActive: orderedActive.length,
    };
}

/**
 * Parses and validates a 1-based target position input (never clamps).
 */
export function parseValidTargetPosition(rawTarget: unknown, totalActive: number): number {
    if (totalActive <= 0) {
        throw new Error('No active customers available to reorder');
    }

    let parsed: number;
    if (typeof rawTarget === 'number') {
        if (!Number.isFinite(rawTarget) || !Number.isInteger(rawTarget)) {
            throw new Error('Target position must be a whole number');
        }
        parsed = rawTarget;
    } else if (typeof rawTarget === 'string') {
        const trimmed = rawTarget.trim();
        if (!/^-?\d+$/.test(trimmed)) {
            throw new Error('Target position must be a positive whole number');
        }
        parsed = parseInt(trimmed, 10);
    } else {
        throw new Error('Target position is required');
    }

    if (parsed < 1 || parsed > totalActive) {
        throw new Error(`Target position must be between 1 and ${totalActive} (received ${parsed})`);
    }

    return parsed;
}

/**
 * Computes Method 1 (Slot-Preserving Active Rotation) updates for moving `customerId`
 * to exact 1-based global active position `rawTargetPosition`.
 *
 * - Never touches soft-deleted customers.
 * - Never modifies customers outside [min(fromPos, targetPos) .. max(fromPos, targetPos)].
 * - Never clamps invalid target positions.
 */
export function computeActiveSlotRotation<T extends OrderableCustomer>(
    orderedActive: T[],
    customerId: string,
    rawTargetPosition: unknown
): SlotRotationResult {
    const totalActive = orderedActive.length;
    const fromIndex = orderedActive.findIndex((c) => c.id === customerId);

    if (fromIndex === -1) {
        throw new Error('Customer is inactive/deleted or not found in active customer list');
    }

    const targetPosition = parseValidTargetPosition(rawTargetPosition, totalActive);
    const fromPosition = fromIndex + 1;
    const targetIndex = targetPosition - 1;
    const currentCode = orderedActive[fromIndex].customer_code;

    if (fromPosition === targetPosition) {
        return {
            changed: false,
            fromPosition,
            targetPosition,
            totalActive,
            oldCode: currentCode,
            newCode: currentCode,
            updates: [],
        };
    }

    const startIdx = Math.min(fromIndex, targetIndex);
    const endIdx = Math.max(fromIndex, targetIndex);
    const affectedSlice = orderedActive.slice(startIdx, endIdx + 1);

    // Ensure every customer in the affected slice has a numeric customer_code slot
    for (const c of affectedSlice) {
        if (!NUMERIC_CODE_RE.test(String(c.customer_code || '').trim())) {
            throw new Error(
                `Cannot reorder across customer "${c.name || c.id}" because their ID code ("${c.customer_code}") is non-numeric`
            );
        }
    }

    // Preserve the exact existing numeric slots held by the affected active customers
    const existingSlots = affectedSlice.map((c) => String(c.customer_code).trim());

    // Remove the moved customer from the slice and insert at its new relative position
    const movedRelativeIdx = fromIndex - startIdx;
    const targetRelativeIdx = targetIndex - startIdx;
    const rearrangedSlice = affectedSlice.slice();
    const [movedCustomer] = rearrangedSlice.splice(movedRelativeIdx, 1);
    rearrangedSlice.splice(targetRelativeIdx, 0, movedCustomer);

    const updates: SlotRotationUpdate[] = [];
    for (let i = 0; i < rearrangedSlice.length; i++) {
        const cust = rearrangedSlice[i];
        const newCode = existingSlots[i];
        const oldCode = String(cust.customer_code).trim();
        if (oldCode !== newCode) {
            updates.push({
                id: cust.id,
                name: cust.name || '',
                oldCode,
                newCode,
                fromPosition: orderedActive.findIndex((x) => x.id === cust.id) + 1,
                toPosition: startIdx + i + 1,
            });
        }
    }

    const movedUpdate = updates.find((u) => u.id === customerId);

    return {
        changed: updates.length > 0,
        fromPosition,
        targetPosition,
        totalActive,
        oldCode: currentCode,
        newCode: movedUpdate ? movedUpdate.newCode : currentCode,
        updates,
    };
}
