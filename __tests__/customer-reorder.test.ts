import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import {
    buildGlobalActivePositionMap,
    compareCustomersByGlobalOrder,
    computeActiveSlotRotation,
    parseValidTargetPosition,
    type OrderableCustomer,
} from '../lib/customer-order';
import { executeCustomerReorder } from '../lib/customer-reorder-db';

function makeCustomersWithDeletedGaps(activeCount = 50, deletedIndices = [10, 25]): OrderableCustomer[] {
    const all: OrderableCustomer[] = [];
    let code = 1;
    let activeCreated = 0;

    while (activeCreated < activeCount) {
        if (deletedIndices.includes(code)) {
            all.push({
                id: `del-${code}`,
                name: `Deleted Customer ${code}`,
                customer_code: String(code),
                deleted_at: '2026-08-01T00:00:00Z',
                is_kabarka: false,
                is_unassignable: false,
            });
            code++;
            continue;
        }

        activeCreated++;
        all.push({
            id: `cust-${activeCreated}`,
            name: `Customer ${String(activeCreated).padStart(2, '0')}`,
            customer_code: String(code),
            deleted_at: null,
            is_kabarka: activeCreated === 15,
            is_unassignable: activeCreated === 20,
        });
        code++;
    }
    return all;
}

async function createTestPostgresWithSchema(customers: OrderableCustomer[]) {
    const db = new PGlite();
    await db.exec(`
        CREATE TABLE "Customer" (
            id TEXT PRIMARY KEY,
            customer_code TEXT NOT NULL UNIQUE,
            name TEXT NOT NULL,
            is_kabarka BOOLEAN DEFAULT false,
            is_unassignable BOOLEAN DEFAULT false,
            created_at TIMESTAMPTZ DEFAULT NOW(),
            deleted_at TIMESTAMPTZ
        );
    `);

    for (const c of customers) {
        await db.query(
            `INSERT INTO "Customer" (id, customer_code, name, is_kabarka, is_unassignable, deleted_at)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [c.id, c.customer_code, c.name, !!c.is_kabarka, !!c.is_unassignable, c.deleted_at || null]
        );
    }

    return db;
}

async function fetchReloadedGlobalActiveOrder(db: PGlite) {
    // Matches exact SQL ORDER BY used by /api/daily-book-init and /api/customers
    const { rows } = await db.query<{
        id: string;
        name: string;
        customer_code: string;
        is_kabarka: boolean;
        is_unassignable: boolean;
        deleted_at: string | null;
        global_position: number;
    }>(`
        WITH ordered AS (
            SELECT
                id, name, customer_code, is_kabarka, is_unassignable, deleted_at,
                ROW_NUMBER() OVER (
                    ORDER BY
                        CASE WHEN customer_code ~ '^[0-9]+$' THEN customer_code::int ELSE 999999 END ASC,
                        LOWER(COALESCE(name, '')) ASC,
                        id ASC
                )::int AS global_position
            FROM "Customer"
            WHERE deleted_at IS NULL
        )
        SELECT * FROM ordered ORDER BY global_position ASC
    `);
    return rows;
}

async function runReorderTransaction(db: PGlite, customerId: string, targetPosition: unknown) {
    // PGlite single connection: wrap in explicit BEGIN/COMMIT/ROLLBACK
    await db.query('BEGIN');
    try {
        const res = await executeCustomerReorder(db, customerId, targetPosition);
        if (!res.changed) {
            await db.query('ROLLBACK');
        } else {
            await db.query('COMMIT');
        }
        return res;
    } catch (err) {
        await db.query('ROLLBACK');
        throw err;
    }
}

describe('Method 1 Customer Ordering & Reorder (Global Active Position)', () => {
    test('Unit: Position 48 -> 44 with 2 deleted gaps (#10, #25) lands at exact global active #44', () => {
        const customers = makeCustomersWithDeletedGaps(50, [10, 25]);
        const { orderedActive, positionById } = buildGlobalActivePositionMap(customers);

        // Sanity check: active #48 has customer_code '50' because #10 and #25 are deleted
        const cust48 = orderedActive[47];
        assert.equal(cust48.id, 'cust-48');
        assert.equal(cust48.customer_code, '50');
        assert.equal(positionById.get(cust48.id), 48);

        const rotation = computeActiveSlotRotation(orderedActive, cust48.id, 44);
        assert.equal(rotation.changed, true);
        assert.equal(rotation.fromPosition, 48);
        assert.equal(rotation.targetPosition, 44);
        assert.equal(rotation.updates.length, 5); // ONLY active positions 44..48 rotate

        // Apply updates to in-memory list
        const updatedMap = new Map(rotation.updates.map((u) => [u.id, u.newCode]));
        const afterCustomers = customers.map((c) =>
            updatedMap.has(c.id) ? { ...c, customer_code: updatedMap.get(c.id)! } : c
        );

        // Deleted customers must remain 100% untouched
        assert.equal(afterCustomers.find((c) => c.id === 'del-10')?.customer_code, '10');
        assert.equal(afterCustomers.find((c) => c.id === 'del-25')?.customer_code, '25');

        const afterOrder = buildGlobalActivePositionMap(afterCustomers);
        assert.equal(afterOrder.positionById.get('cust-48'), 44, 'cust-48 must land at exact #44');
        assert.equal(afterOrder.positionById.get('cust-44'), 45, 'former #44 shifts to #45');
        assert.equal(afterOrder.positionById.get('cust-47'), 48, 'former #47 shifts to #48');
        assert.equal(afterOrder.positionById.get('cust-49'), 49, '#49 untouched');
    });

    test('PostgreSQL (PGlite): Move #48 -> #44, #44 -> #48, first (#1), last (#50), and same position', async () => {
        const initial = makeCustomersWithDeletedGaps(50, [10, 25]);
        const db = await createTestPostgresWithSchema(initial);

        try {
            // 1. Move #48 -> #44 (upward across deleted gaps)
            const r1 = await runReorderTransaction(db, 'cust-48', 44);
            assert.equal(r1.changed, true);
            assert.equal(r1.targetPosition, 44);

            let reloaded = await fetchReloadedGlobalActiveOrder(db);
            assert.equal(reloaded.find((r) => r.id === 'cust-48')?.global_position, 44);
            assert.equal(reloaded.find((r) => r.id === 'cust-44')?.global_position, 45);
            assert.equal(reloaded.find((r) => r.id === 'cust-47')?.global_position, 48);

            // Verify deleted rows still untouched in DB
            const delRows = await db.query<{ id: string; customer_code: string }>(
                `SELECT id, customer_code FROM "Customer" WHERE deleted_at IS NOT NULL ORDER BY id`
            );
            assert.deepEqual(delRows.rows, [
                { id: 'del-10', customer_code: '10' },
                { id: 'del-25', customer_code: '25' },
            ]);

            // 2. Move cust-48 (now at #44) back down -> #48
            const r2 = await runReorderTransaction(db, 'cust-48', 48);
            assert.equal(r2.fromPosition, 44);
            assert.equal(r2.targetPosition, 48);

            reloaded = await fetchReloadedGlobalActiveOrder(db);
            assert.equal(reloaded.find((r) => r.id === 'cust-48')?.global_position, 48);
            assert.equal(reloaded.find((r) => r.id === 'cust-44')?.global_position, 44);

            // 3. Move cust-30 -> first position (#1) across deleted slots #10 and #25
            await runReorderTransaction(db, 'cust-30', 1);
            reloaded = await fetchReloadedGlobalActiveOrder(db);
            assert.equal(reloaded[0].id, 'cust-30');
            assert.equal(reloaded[0].global_position, 1);

            // 4. Move cust-30 (now #1) -> last valid position (#50)
            await runReorderTransaction(db, 'cust-30', 50);
            reloaded = await fetchReloadedGlobalActiveOrder(db);
            assert.equal(reloaded[49].id, 'cust-30');
            assert.equal(reloaded[49].global_position, 50);

            // 5. Move cust-10 -> current position (#10 -> #10) is a safe no-op
            const curPos10 = reloaded.find((r) => r.id === 'cust-10')!.global_position;
            const rSame = await runReorderTransaction(db, 'cust-10', curPos10);
            assert.equal(rSame.changed, false);
            assert.equal(rSame.updates.length, 0);
        } finally {
            await db.close();
        }
    });

    test('PostgreSQL (PGlite): Strict validation rejects 0, negative, decimals, and out-of-range without clamping', async () => {
        const initial = makeCustomersWithDeletedGaps(50, [10, 25]);
        const db = await createTestPostgresWithSchema(initial);

        try {
            await assert.rejects(() => runReorderTransaction(db, 'cust-1', 0), /between 1 and 50/);
            await assert.rejects(() => runReorderTransaction(db, 'cust-1', -3), /between 1 and 50/);
            await assert.rejects(() => runReorderTransaction(db, 'cust-1', 51), /between 1 and 50/);
            await assert.rejects(() => runReorderTransaction(db, 'cust-1', 999), /between 1 and 50/);
            await assert.rejects(() => runReorderTransaction(db, 'cust-1', 44.5), /whole number/);
            await assert.rejects(() => runReorderTransaction(db, 'cust-1', 'abc'), /positive whole number/);
            await assert.rejects(() => runReorderTransaction(db, 'del-10', 5), /inactive\/deleted/);

            // Confirm no positions changed after rejected moves
            const reloaded = await fetchReloadedGlobalActiveOrder(db);
            assert.equal(reloaded.find((r) => r.id === 'cust-1')?.global_position, 1);
            assert.equal(reloaded.find((r) => r.id === 'cust-50')?.global_position, 50);
        } finally {
            await db.close();
        }
    });

    test('Hidden (is_unassignable) and Kabarka (is_kabarka) customers stay in global active order and rotate accurately', async () => {
        const initial = makeCustomersWithDeletedGaps(50, [10, 25]);
        // cust-15 is Kabarka, cust-20 is Hide from Assignments (unassignable)
        const db = await createTestPostgresWithSchema(initial);

        try {
            // Move Kabarka customer (#15) to #5
            await runReorderTransaction(db, 'cust-15', 5);
            // Move Hidden customer (#20) to #44
            await runReorderTransaction(db, 'cust-20', 44);

            const reloaded = await fetchReloadedGlobalActiveOrder(db);
            const kabarka = reloaded.find((r) => r.id === 'cust-15');
            const hidden = reloaded.find((r) => r.id === 'cust-20');

            assert.equal(kabarka?.global_position, 5);
            assert.equal(kabarka?.is_kabarka, true);
            assert.equal(hidden?.global_position, 44);
            assert.equal(hidden?.is_unassignable, true);
        } finally {
            await db.close();
        }
    });

    test('Priority pinning (assigned_customer_ids) does not distort canonical Global Active Position', () => {
        const customers = makeCustomersWithDeletedGaps(50, [10, 25]);
        const priorityIds = new Set(['cust-48', 'cust-49']);

        // Global map ignores priority pinning so #48 stays #48 globally
        const { positionById } = buildGlobalActivePositionMap(customers);
        assert.equal(positionById.get('cust-48'), 48);
        assert.equal(positionById.get('cust-44'), 44);

        // UI visual sort pins priorityIds first, yet each row still keeps its canonical global position
        const uiSorted = customers
            .filter((c) => !c.deleted_at)
            .slice()
            .sort((a, b) => {
                const pa = priorityIds.has(a.id) ? 1 : 0;
                const pb = priorityIds.has(b.id) ? 1 : 0;
                if (pa !== pb) return pb - pa;
                return compareCustomersByGlobalOrder(a, b);
            });

        assert.equal(uiSorted[0].id, 'cust-48');
        assert.equal(positionById.get(uiSorted[0].id), 48, 'Pinned top row still reports Global #48');
    });

    test('Sequential/serialized concurrent admin reorders keep unique codes and deterministic positions', async () => {
        const initial = makeCustomersWithDeletedGaps(50, [10, 25]);
        const db = await createTestPostgresWithSchema(initial);

        try {
            // Admin A moves cust-48 -> #44, Admin B moves cust-49 -> #44 immediately after
            await runReorderTransaction(db, 'cust-48', 44);
            await runReorderTransaction(db, 'cust-49', 44);

            const reloaded = await fetchReloadedGlobalActiveOrder(db);
            assert.equal(reloaded.length, 50);
            assert.equal(reloaded.find((r) => r.id === 'cust-49')?.global_position, 44);
            assert.equal(reloaded.find((r) => r.id === 'cust-48')?.global_position, 45);

            // Verify all 50 active codes are unique and strictly increasing
            const codes = reloaded.map((r) => parseInt(r.customer_code, 10));
            assert.equal(new Set(codes).size, 50);
            for (let i = 1; i < codes.length; i++) {
                assert.ok(codes[i] > codes[i - 1], `Expected strictly increasing codes at index ${i}`);
            }
        } finally {
            await db.close();
        }
    });

    test('parseValidTargetPosition rejects empty/NaN/non-integer/out-of-bounds cleanly', () => {
        assert.equal(parseValidTargetPosition('44', 50), 44);
        assert.throws(() => parseValidTargetPosition('', 50));
        assert.throws(() => parseValidTargetPosition('0', 50));
        assert.throws(() => parseValidTargetPosition('-1', 50));
        assert.throws(() => parseValidTargetPosition('51', 50));
        assert.throws(() => parseValidTargetPosition(NaN, 50));
    });
});
