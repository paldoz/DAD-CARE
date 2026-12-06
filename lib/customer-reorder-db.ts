import {
    compareCustomersByGlobalOrder,
    computeActiveSlotRotation,
    type OrderableCustomer,
    type SlotRotationResult,
} from './customer-order';

export interface QueryableClient {
    query: (text: string, params?: any[]) => Promise<{ rows: any[]; rowCount?: number | null }>;
}

/**
 * Executes Method 1 (Slot-Preserving Active Rotation) inside an existing database transaction.
 *
 * Concurrency & Data Safety:
 *  - Acquires transaction-scoped advisory lock `customer_reorder` so concurrent admin reorders serialize cleanly.
 *  - Locks ONLY active rows (`deleted_at IS NULL`) with `FOR UPDATE`.
 *  - NEVER modifies soft-deleted customers (`deleted_at IS NOT NULL`).
 *  - Uses row-unique temporary codes (`__reorder_tmp_<id>`) ONLY on the affected slice before assigning rotated slots.
 */
export async function executeCustomerReorder(
    client: QueryableClient,
    customerId: string,
    rawTargetPosition: unknown
): Promise<SlotRotationResult> {
    // Serialize concurrent customer reorders across admins until COMMIT/ROLLBACK
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('customer_reorder'))`);

    // Lock active customers in canonical global order
    const { rows: activeRows } = await client.query(`
        SELECT id, name, customer_code, deleted_at
        FROM "Customer"
        WHERE deleted_at IS NULL
        ORDER BY
            CASE WHEN customer_code ~ '^[0-9]+$' THEN customer_code::int ELSE 999999 END ASC,
            LOWER(COALESCE(name, '')) ASC,
            id ASC
        FOR UPDATE
    `);

    const orderedActive: OrderableCustomer[] = activeRows.slice().sort(compareCustomersByGlobalOrder);
    const rotation = computeActiveSlotRotation(orderedActive, customerId, rawTargetPosition);

    if (!rotation.changed || rotation.updates.length === 0) {
        return rotation;
    }

    const ids = rotation.updates.map((u) => u.id);
    const tmpCodes = rotation.updates.map((u) => `__reorder_tmp_${u.id}`);
    const newCodes = rotation.updates.map((u) => u.newCode);

    // Step 1: Move ONLY the affected active slice to unique temporary codes to avoid UNIQUE violations
    await client.query(
        `
        UPDATE "Customer" AS c
        SET customer_code = data.tmp_code
        FROM (
            SELECT unnest($1::text[]) AS id, unnest($2::text[]) AS tmp_code
        ) AS data
        WHERE c.id = data.id
          AND c.deleted_at IS NULL
        `,
        [ids, tmpCodes]
    );

    // Step 2: Assign the preserved numeric slots in rotated order
    await client.query(
        `
        UPDATE "Customer" AS c
        SET customer_code = data.new_code
        FROM (
            SELECT unnest($1::text[]) AS id, unnest($2::text[]) AS new_code
        ) AS data
        WHERE c.id = data.id
          AND c.deleted_at IS NULL
        `,
        [ids, newCodes]
    );

    return rotation;
}
